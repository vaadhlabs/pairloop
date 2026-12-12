import { rm } from "node:fs/promises";
import { join } from "node:path";
import { NAME } from "../constants.js";
import { diffSince, hasRef, restore, snapshot, snapshotRef } from "../git/git.js";
import { runMembers, snapshotMembers, restoreMembers } from "../run/members.js";
import { dropSessions } from "../run/sessions.js";
import { acquireLock, acquireLockIn, readStatus, runDir, runDirIn, RUN_ID, writeStatus, type Status } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { workspaceArg } from "../util/shell.js";
import { runTreeAlive, treeGone } from "../worktree/tree.js";
import { workspaceMismatch } from "./apply.js";
import { guard } from "./common.js";

export type RestoreResult = { ok: boolean; message: string };

/** `round 2 (fix-1)` for a round snapshot, the bare label otherwise. */
export function snapshotName(status: Status, label: string): string {
  const r = (status.rounds ?? []).find((x) => x.label === label);
  return r ? `round ${r.round} (${label})` : label;
}

/** A round number becomes its snapshot label through status.rounds; anything else is a label already. */
function resolveLabel(status: Status, which: string): { label: string } | { error: string } {
  if (!/^\d+$/.test(which)) return { label: which };
  const r = (status.rounds ?? []).find((x) => x.round === Number(which));
  if (r) return { label: r.label };
  const have = (status.rounds ?? []).map((x) => `${x.round} (${x.label})`).join(", ");
  return { error: `no round ${which} in run ${status.id}; rounds: ${have || "none"}` };
}

async function statusOf(dir: string): Promise<Status | null> {
  try {
    return await readStatus(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/**
 * Puts a run's snapshot back in the tree the run works in: the project's, or the run's own worktree (never the
 * project's for a worktree run). `which` is a round number or a snapshot label. Throws LockError while that tree
 * is in use; a missing run, a bad id, an unknown label or a worktree removed by hand come back as { ok: false }.
 */
export async function restoreRun(root: string, runId: string, which: string, ws?: Workspace): Promise<RestoreResult> {
  if (!RUN_ID.test(runId)) return { ok: false, message: `no run named ${runId}` };
  const dir = ws ? runDirIn(ws.stateDir, runId) : runDir(root, runId);
  const first = await statusOf(dir);
  if (!first) return { ok: false, message: `no run named ${runId}` };
  const mismatch = workspaceMismatch(first, ws);
  if (mismatch) return { ok: false, message: mismatch };
  if (first.state === "applied" || first.state === "discarded") {
    return { ok: false, message: `this run was ${first.state}; its worktree is removed, so there is nothing to restore into` };
  }
  if (first.members) return restoreAll(dir, runId, which, ws as Workspace);
  const inWorktree = first.worktree !== undefined;
  // Held for the whole restore: refuses while a run works in that tree and keeps one from starting meanwhile.
  // A restore isn't a run, so it never counts against parallel.max.
  const release = await acquireLock(root, runId, inWorktree ? { worktree: true, max: Number.POSITIVE_INFINITY } : undefined);
  try {
    const status = await statusOf(dir);
    if (!status) return { ok: false, message: `no run named ${runId}` };
    const tree = status.worktree ?? root;
    const links = status.links ?? [];
    if (status.worktree !== undefined && !(await runTreeAlive(status.worktree))) return { ok: false, message: treeGone(runId) };
    const resolved = resolveLabel(status, which);
    if ("error" in resolved) return { ok: false, message: resolved.error };
    const { label } = resolved;
    const name = snapshotName(status, label);
    const ref = Object.hasOwn(status.snapshots, label) ? status.snapshots[label] : undefined;
    if (!ref || !(await hasRef(tree, ref))) {
      const have = Object.keys(status.snapshots).sort();
      return { ok: false, message: `no snapshot "${label}" in run ${runId}; available: ${have.join(", ") || "none"}` };
    }
    const where = status.worktree !== undefined ? `the run's worktree (${status.worktree})` : "the working tree";
    if ((await diffSince(tree, ref, links)) === "") {
      return { ok: true, message: `${where} already matches ${name} of run ${runId}` };
    }
    // Never throw away work: the tree being replaced goes under a label of its own.
    let kept = "before-restore";
    for (let n = 2; kept in status.snapshots; n++) kept = `before-restore-${n}`;
    status.snapshots[kept] = await snapshot(tree, runId, kept, links);
    // the implementer's and reviewer's sessions remember the tree being replaced; a resumed run starts them over
    dropSessions(status, ["implementer", "reviewer"]);
    await writeStatus(dir, status);
    await restore(tree, ref, links);
    // result.patch described the worktree before the restore; apply and the end of a resume build it again
    if (status.worktree !== undefined) await rm(join(dir, "result.patch"), { force: true });
    const into = status.worktree !== undefined ? ` in ${where}` : "";
    return { ok: true, message: `restored ${name} of run ${runId}${into}; the tree it replaced is kept: ${NAME} restore ${runId} ${kept}` };
  } finally {
    await release();
  }
}

/**
 * restore for a workspace run: every member's worktree goes back to the same round or label. Refused, naming the
 * member, when any member's worktree is gone or already applied (its tree was removed with the patch). What each
 * tree held is kept first, under one new label in every member.
 */
async function restoreAll(dir: string, runId: string, which: string, ws: Workspace): Promise<RestoreResult> {
  const release = await acquireLockIn(ws.stateDir, runId, { worktree: true, max: Number.POSITIVE_INFINITY });
  try {
    const status = await statusOf(dir);
    if (!status || !status.members) return { ok: false, message: `no run named ${runId}` };
    const applied = new Set(status.applied ?? []);
    for (const m of status.members) {
      if (applied.has(m.name)) return { ok: false, message: `member ${m.name} of run ${runId} is already applied; its worktree is removed, so there is nothing to restore into` };
      if (!(await runTreeAlive(m.worktree))) return { ok: false, message: treeGone(runId, { member: m.name, workspace: ws.file }) };
    }
    const resolved = resolveLabel(status, which);
    if ("error" in resolved) return { ok: false, message: resolved.error };
    const { label } = resolved;
    const name = snapshotName(status, label);
    const refs: Record<string, string> = {};
    for (const m of status.members) {
      const sha = Object.hasOwn(m.snapshots, label) ? m.snapshots[label] : undefined;
      if (!sha || !(await hasRef(m.worktree, sha))) {
        const have = Object.keys(m.snapshots).sort();
        return { ok: false, message: `no snapshot "${label}" in member ${m.name} of run ${runId}; available: ${have.join(", ") || "none"}` };
      }
      refs[m.name] = sha;
    }
    const members = runMembers(status, "", "");
    const differs: string[] = [];
    for (const m of members) if ((await diffSince(m.tree, refs[m.name]!, m.links)) !== "") differs.push(m.name);
    if (differs.length === 0) return { ok: true, message: `every member's worktree already matches ${name} of run ${runId}` };
    // Never throw away work: what the trees hold goes under a label of its own, in every member.
    let kept = "before-restore";
    for (let n = 2; kept in status.snapshots; n++) kept = `before-restore-${n}`;
    const shas = await snapshotMembers(members, runId, kept);
    for (const m of status.members) m.snapshots[kept] = shas[m.name]!;
    status.snapshots[kept] = snapshotRef(runId, kept);
    dropSessions(status, ["implementer", "reviewer"]);
    await writeStatus(dir, status);
    const done: string[] = [];
    for (const m of members) {
      try {
        await restoreMembers([m], refs);
        done.push(m.name);
      } catch (e) {
        const why = e instanceof Error ? e.message.split("\n")[0] : String(e);
        const undo = `${NAME} restore ${runId} ${kept}${workspaceArg(ws.file)}`;
        for (const x of status.members) await rm(join(dir, `result-${x.name}.patch`), { force: true });
        return { ok: false, message: `member ${m.name} could not be restored (${why}); restored ${done.join(", ") || "no member"}, the rest are as they were. What the trees held is kept; ${undo} puts it all back` };
      }
    }
    // the patches described the worktrees before the restore; apply and the end of a resume build them again
    for (const m of status.members) await rm(join(dir, `result-${m.name}.patch`), { force: true });
    return {
      ok: true,
      message: `restored ${name} of run ${runId} in ${members.length} member worktree${members.length === 1 ? "" : "s"} (${differs.join(", ")} changed); what they held is kept: ${NAME} restore ${runId} ${kept}${workspaceArg(ws.file)}`,
    };
  } finally {
    await release();
  }
}

export async function restoreCommand(root: string, runId: string, which: string, ws?: Workspace): Promise<number> {
  return guard(async () => {
    const r = await restoreRun(root, runId, which, ws);
    (r.ok ? console.log : console.error)(r.message);
    return r.ok ? 0 : 1;
  });
}
