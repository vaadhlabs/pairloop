import { deleteRunRefs } from "../git/git.js";
import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { acquireLock, acquireLockIn, RUN_ID, writeStatus, type Status } from "../run/store.js";
import { workspaceTrees } from "../run/workspace-run.js";
import type { Workspace } from "../workspace/file.js";
import { removeRunTree, runTreeAlive } from "../worktree/tree.js";
import { Out, notSettleable, printLine, rebuildMemberPatch, rebuildPatch, runDirOf, statusOrNull, workspaceMismatch, type OnLine, type Settled, type WorkspaceOpts } from "./apply.js";
import { guard } from "./common.js";

/**
 * Drops a worktree run: removes its worktree (fine when the user already deleted it) and its snapshot refs,
 * marks it discarded and keeps the run folder, whose result.patch is first rebuilt from the worktree as it is,
 * so the record matches what was dropped. Refused while the run holds its lock.
 */
export async function discardRun(root: string, runId: string, onLine?: OnLine, opts: WorkspaceOpts = {}): Promise<Settled> {
  const out = new Out(onLine);
  const code = await (async (): Promise<number> => {
    const dir = runDirOf(root, runId, opts.workspace);
    const first = RUN_ID.test(runId) ? await statusOrNull(dir) : null;
    if (!first) return out.none(runId);
    const mismatch = workspaceMismatch(first, opts.workspace);
    if (mismatch) return out.fail(mismatch);
    if (first.members) return discardMembers(runId, dir, opts.workspace as Workspace, out);
    const refusal = notSettleable(first, "discard");
    if (refusal) return out.fail(refusal);
    const release = await acquireLock(root, runId, { worktree: true, max: Number.POSITIVE_INFINITY });
    try {
      const status = await statusOrNull(dir);
      if (!status) return out.none(runId);
      const again = notSettleable(status, "discard");
      if (again) return out.fail(again);
      // discard is how a broken run gets cleared, so a worktree git can't diff any more must not stop it
      await rebuildPatch(status, dir).catch((e: Error) => out.warn(`couldn't rebuild result.patch from the worktree (${e.message.split("\n")[0]}); discarding anyway`));
      await removeRunTree(root, runId);
      const refs = await deleteRunRefs(root, runId);
      status.state = "discarded";
      delete status.reason;
      status.updated_at = new Date().toISOString();
      await writeStatus(dir, status);
      out.log(`discarded run ${runId}: worktree removed, ${refs} snapshot ref${refs === 1 ? "" : "s"} deleted; the run folder is kept`);
      return 0;
    } finally {
      await release();
    }
  })();
  return out.settled(code);
}

/**
 * discard for a workspace run: every member's worktree goes (one already removed by hand, or by a partial apply,
 * is fine) and so do the run's snapshot refs in every member repo; members already applied stay applied and are
 * named. The run folder is kept.
 */
async function discardMembers(runId: string, dir: string, ws: Workspace, out: Out): Promise<number> {
  const first = (await statusOrNull(dir)) as Status;
  const refusal = notSettleable(first, "discard");
  if (refusal) return out.fail(refusal);
  const release = await acquireLockIn(ws.stateDir, runId, { worktree: true, max: Number.POSITIVE_INFINITY });
  try {
    const status = await statusOrNull(dir);
    if (!status || !status.members) return out.none(runId);
    const again = notSettleable(status, "discard");
    if (again) return out.fail(again);
    const members = status.members;
    const applied = new Set(status.applied ?? []);
    const trees = workspaceTrees(ws, members.map((m) => m.repo));
    // the record should match what was dropped; a tree git can't diff must not stop the discard
    for (const m of members) {
      if (applied.has(m.name)) continue;
      await rebuildMemberPatch(m, join(dir, `result-${m.name}.patch`)).catch((e: Error) => out.warn(`couldn't rebuild the patch of ${m.name} from its worktree (${e.message.split("\n")[0]}); discarding anyway`));
    }
    let refs = 0;
    let removed = 0;
    for (const m of [...members].reverse()) {
      // an applied member's worktree normally went with its patch; one that survived goes now
      const alive = await runTreeAlive(m.worktree);
      if (!applied.has(m.name) || alive) {
        await removeRunTree(m.repo, runId, { at: m.worktree, workspace: trees });
        if (alive) removed++;
      }
      refs += await deleteRunRefs(m.repo, runId);
    }
    if (status.worktree !== undefined) await rmdir(status.worktree).catch(() => {});
    status.state = "discarded";
    delete status.reason;
    status.updated_at = new Date().toISOString();
    await writeStatus(dir, status);
    const n = removed;
    out.log(`discarded run ${runId}: ${n} member worktree${n === 1 ? "" : "s"} removed, ${refs} snapshot ref${refs === 1 ? "" : "s"} deleted in ${members.length} repo${members.length === 1 ? "" : "s"}; the run folder is kept`);
    if (applied.size) out.log(`already applied and left as they are: ${[...applied].join(", ")}`);
    return 0;
  } finally {
    await release();
  }
}

/** The CLI command: prints what discardRun says. */
export async function discardCommand(root: string, runId: string, opts: WorkspaceOpts = {}): Promise<number> {
  return guard(async () => (await discardRun(root, runId, printLine, opts)).code);
}
