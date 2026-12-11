import { rmdir } from "node:fs/promises";
import { join } from "node:path";
import { memberWorktree } from "../config/load.js";
import type { Config } from "../config/schema.js";
import { deleteRunRefs, dropRefsOnExit, hasRunRefs, headState, keepRefs, snapshotRef, sweepTempIndexes, type WorkspaceTrees } from "../git/git.js";
import type { Workspace } from "../workspace/file.js";
import { createRunTree, keepRunTree, removeRunTree, runTreeAlive, treeGone } from "../worktree/tree.js";
import { snapshotMembers, type RunMember } from "./members.js";
import { RunRefused } from "./refused.js";
import { createRunIn, newRunId, newRunMarks, writeStatus, type MemberStatus, type Status } from "./store.js";

/** The workspace's file, worktrees folder and member repos, which the worktree guard checks every member tree against. */
export function workspaceTrees(ws: Pick<Workspace, "file" | "stateDir">, repos: readonly string[]): WorkspaceTrees {
  return { file: ws.file, dir: join(ws.stateDir, "worktrees"), repos };
}

/** The folder a workspace run's agents work in: `<stateDir>/worktrees/<id>/`, holding only the member worktrees. */
export const runFolder = (stateDir: string, id: string) => join(stateDir, "worktrees", id);

/**
 * Makes a worktree of every member, in folder order, at `<stateDir>/worktrees/<id>/<name>`, each carrying that
 * member's current changes and set up with its own worktree settings. If one fails, the ones already made are
 * removed and the run is refused with the member named.
 */
export async function createMemberTrees(
  ws: Workspace,
  id: string,
  config: Config,
  opts: { signal?: AbortSignal; log?: (m: string) => void },
): Promise<{ folder: string; members: RunMember[] }> {
  const folder = runFolder(ws.stateDir, id);
  const workspace = workspaceTrees(ws, ws.members.map((m) => m.repo));
  const made: RunMember[] = [];
  try {
    for (const m of ws.members) {
      let tree: Awaited<ReturnType<typeof createRunTree>>;
      try {
        tree = await createRunTree(m.repo, id, memberWorktree(config, m.name), {
          setupTimeoutS: config.tests.timeout_s,
          at: join(folder, m.name),
          workspace,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        throw new RunRefused(`${m.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      made.push({ name: m.name, repo: m.repo, tree: tree.path, links: tree.links });
      for (const note of tree.notes) opts.log?.(`[worktree] ${m.name}: ${note}`);
    }
  } catch (e) {
    await removeMemberTrees(ws, id, made, opts.log);
    throw e;
  }
  return { folder, members: made };
}

/**
 * Undoes a run that never started: each member's worktree and its `refs/pairloop/<id>/` snapshot refs (the id was
 * unused when the run began, so they are all this run's), then the run's folder of worktrees if that left it
 * empty. Never throws; what couldn't be removed is said through `log`.
 */
export async function removeMemberTrees(
  ws: Pick<Workspace, "file" | "stateDir">,
  id: string,
  members: readonly RunMember[],
  log?: (m: string) => void,
): Promise<void> {
  const workspace = workspaceTrees(ws, members.map((m) => m.repo));
  const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
  for (const m of [...members].reverse()) {
    await removeRunTree(m.repo, id, { at: m.tree, workspace }).catch((e) => log?.(`[worktree] could not remove ${m.tree}: ${why(e)}`));
    await deleteRunRefs(m.repo, id).catch((e) => log?.(`[worktree] could not remove the refs/pairloop/${id}/ snapshots in ${m.repo}: ${why(e)}`));
    keepRefs(m.repo, id);
  }
  await rmdir(runFolder(ws.stateDir, id)).catch(() => {});
}

/**
 * `id`, or a fresh one, so that no member repo has snapshot refs under `refs/pairloop/<id>/` yet: a run's refs are then
 * all its own, and a failed start can drop them. An id the caller fixed (`fixed`) is refused instead of redrawn.
 */
export async function unusedRunId(ws: Pick<Workspace, "members">, id: string, fixed: boolean): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const used = [];
    for (const m of ws.members) if (await hasRunRefs(m.repo, id)) used.push(m.name);
    if (used.length === 0) return id;
    if (fixed) throw new RunRefused(`run id ${id} already has snapshots in ${used.join(", ")}; use another id`);
    id = newRunId();
  }
  throw new RunRefused("could not find an unused run id; try again");
}

/** The run exists now: a hard exit keeps every member's worktree and snapshots. */
export function keepMemberTrees(id: string, members: readonly RunMember[]): void {
  for (const m of members) {
    keepRunTree(m.repo, id, m.tree);
    keepRefs(m.repo, id);
  }
}

/** status.json's record of each member at the start: its tree, links, start snapshot, base commit and HEAD. */
export async function memberStatuses(members: readonly RunMember[], start: Record<string, string>): Promise<MemberStatus[]> {
  const out: MemberStatus[] = [];
  for (const m of members) {
    const head = await headState(m.tree);
    out.push({ name: m.name, repo: m.repo, worktree: m.tree, links: m.links, snapshots: { start: start[m.name]! }, base_ref: head.commit, head });
  }
  return out;
}

/**
 * Everything a workspace run needs before its first step, once it holds its lock: the member worktrees, their
 * start snapshots and the run folder with its status.json. If any of it fails, the worktrees made are removed.
 */
export async function startWorkspaceRun(
  ws: Workspace,
  prompt: string,
  id: string,
  config: Config,
  opts: { signal?: AbortSignal; log?: (m: string) => void; allowFailingTests?: boolean },
): Promise<{ dir: string; status: Status }> {
  const trees = await createMemberTrees(ws, id, config, opts);
  // until status.json exists, a hard exit drops the start snapshots along with the worktrees
  for (const m of trees.members) dropRefsOnExit(m.repo, id);
  opts.log?.(`[worktree] ${trees.folder}: one worktree per member, each from its HEAD plus your current changes; your own trees are left alone`);
  let status: Status;
  let dir: string;
  try {
    for (const m of trees.members) await sweepTempIndexes(m.tree);
    const start = await snapshotMembers(trees.members, id, "start");
    ({ dir } = await createRunIn(ws.stateDir, prompt, id));
    const now = new Date().toISOString();
    status = {
      id, prompt, state: "running", step: "plan", round: 0, replans: 0, verdicts: [],
      snapshots: { start: snapshotRef(id, "start") }, started_at: now, updated_at: now, base_ref: "",
      label: "start", rounds: [], worktree: trees.folder, workspace: ws.file, members: await memberStatuses(trees.members, start),
      ...newRunMarks(opts.allowFailingTests),
    };
    await writeStatus(dir, status);
  } catch (e) {
    // no run to discard them through: the worktrees and their snapshots go too
    await removeMemberTrees(ws, id, trees.members, opts.log);
    throw e;
  }
  keepMemberTrees(id, trees.members);
  return { dir, status };
}

/** The first member of a workspace run whose worktree is no longer a worktree of its own, or null. */
export async function goneMember(status: Status): Promise<string | null> {
  for (const m of status.members ?? []) if (!(await runTreeAlive(m.worktree))) return m.name;
  return null;
}

/** The refusal for a run whose worktree is gone, naming the member (and the workspace file) when it is a workspace run; null when every tree is there. */
export async function treeGoneMessage(status: Status): Promise<string | null> {
  if (status.worktree === undefined) return null;
  if (!status.members) return (await runTreeAlive(status.worktree)) ? null : treeGone(status.id);
  const member = await goneMember(status);
  return member === null ? null : treeGone(status.id, { member, workspace: status.workspace ?? "" });
}
