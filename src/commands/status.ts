import { access, readdir } from "node:fs/promises";
import { join } from "node:path";
import { DIR, NAME } from "../constants.js";
import { latestRunIn, readStatus, runDirIn, RUN_ID, type Status } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { workspaceArg } from "../util/shell.js";
import { runTreeAlive } from "../worktree/tree.js";
import { guard } from "./common.js";
import { snapshotName } from "./restore.js";

/** The per-round files a run leaves behind: plan-1.md, review-2.json, tests-1.txt and so on. */
async function roundFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((n) => /-\d+(\.|$)/.test(n)).sort();
}

/** The text `pairloop status` prints, or the problem to report; shared with the MCP server. With `ws`, the workspace's runs. */
export async function statusText(root: string, runId?: string, ws?: Workspace): Promise<{ ok: boolean; text: string }> {
  const state = ws ? ws.stateDir : join(root, DIR);
  const id = runId ?? (await latestRunIn(state));
  if (!id) return { ok: true, text: "no runs yet" };
  if (!RUN_ID.test(id)) return { ok: false, text: `no run named ${id}` };
  const dir = runDirIn(state, id);
  let s;
  try {
    s = await readStatus(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, text: `no run named ${id}` };
    throw e;
  }
  const lines = [
    `run: ${s.id}`,
    `state: ${s.state}`,
    `step: ${s.step}`,
    `round: ${s.round}`,
    `verdicts: ${s.verdicts.length ? s.verdicts.join(", ") : "none yet"}`,
  ];
  if (s.reason) lines.push(`reason: ${s.reason}`);
  if (s.members) lines.push(...(await memberLines(s, dir)));
  else if (s.worktree !== undefined) {
    // a finished worktree run has no worktree any more; that is its state, not something gone missing
    const closed = s.state === "applied" || s.state === "discarded";
    const alive = !closed && (await runTreeAlive(s.worktree));
    if (s.state === "applied") lines.push(`worktree: ${s.worktree} (applied; worktree removed)`);
    else if (s.state === "discarded") lines.push(`worktree: ${s.worktree} (discarded)`);
    else lines.push(`worktree: ${s.worktree}${alive ? "" : ` (gone; ${NAME} discard ${s.id} clears the run)`}`);
    const patch = join(dir, "result.patch");
    if (await access(patch).then(() => true, () => false)) lines.push(`patch: ${patch}`);
    else if (alive) lines.push("patch: not written yet; it is rebuilt from the worktree when the run ends or is applied");
  }
  const snaps = Object.keys(s.snapshots);
  if (snaps.length) lines.push(`snapshots: ${snaps.map((l) => snapshotName(s, l)).join(", ")}`);
  const files = await roundFiles(dir);
  if (files.length) lines.push(`round files: ${files.join(", ")}`);
  return { ok: true, text: lines.join("\n") };
}

const exists = (p: string) => access(p).then(() => true, () => false);

/** A workspace run's lines: the workspace, then each member's worktree and patch. */
async function memberLines(s: Status, dir: string): Promise<string[]> {
  const lines = [`workspace: ${s.workspace}`];
  const closed = s.state === "applied" || s.state === "discarded";
  for (const m of s.members ?? []) {
    const alive = !closed && (await runTreeAlive(m.worktree));
    const done = (s.applied ?? []).includes(m.name);
    const note = closed ? ` (${s.state})` : done ? " (applied; worktree removed)" : alive ? "" : ` (gone; ${NAME} discard ${s.id}${workspaceArg(s.workspace)} clears the run)`;
    lines.push(`member ${m.name}: ${m.worktree}${note}`);
    const patch = join(dir, `result-${m.name}.patch`);
    if (await exists(patch)) lines.push(`  patch: ${patch}`);
  }
  return lines;
}

export async function statusCommand(root: string, runId?: string, ws?: Workspace): Promise<number> {
  return guard(async () => {
    const { ok, text } = await statusText(root, runId, ws);
    (ok ? console.log : console.error)(text);
    return ok ? 0 : 1;
  });
}
