import { mkdir, lstat, readdir, readlink, symlink, copyFile, chmod, realpath, rm } from "node:fs/promises";
import { join, resolve, relative, dirname, isAbsolute, sep } from "node:path";
import { DIR, NAME } from "../constants.js";
import type { Config } from "../config/schema.js";
import { addWorktree, assertTopLevel, changedSinceHead, ensureExcludes, headCommit, ignoredAmong, isTracked, keepWorktree, pathsBetween, realish, removeWorktree, repoTopLevel, trackedTree, untrackedVisible, type WorkspaceTrees } from "../git/git.js";
import { RunRefused } from "../run/refused.js";
import { RUN_ID } from "../run/store.js";
import { workspaceArg } from "../util/shell.js";
import { boundedTail, runShell } from "../steps/tests.js";
import { nestedModules } from "./deps.js";

const treePath = (root: string, runId: string) => join(root, DIR, "worktrees", runId);

/** True when `p` is strictly inside `base` (both absolute). */
function inside(base: string, p: string): boolean {
  const rel = relative(base, p);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** A link path must be relative, stay inside the project and avoid pairloop's and git's own folders; returns it with forward slashes. */
function cleanLink(root: string, raw: string): string {
  const p = raw.replace(/\\/g, "/").replace(/\/+$/, "");
  const abs = resolve(root, p);
  if (p === "" || isAbsolute(p) || /^[a-zA-Z]:/.test(p) || !inside(root, abs)) {
    throw new RunRefused(`worktree.link "${raw}" must be a path inside the project`);
  }
  const rel = relative(root, abs).split(sep).join("/");
  const top = rel.split("/")[0]!.toLowerCase();
  if (top === DIR.toLowerCase() || top === ".git") throw new RunRefused(`worktree.link "${raw}" can't point into ${top}`);
  return rel;
}

function stopIf(signal?: AbortSignal): void {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("aborted");
}

/**
 * Makes `<root>/.pairloop/worktrees/<runId>`, or `opts.at` for a workspace member (inside `opts.workspace.dir`): a
 * detached worktree at HEAD carrying the project's current changes (tracked files copied as they are on disk,
 * untracked files that aren't ignored), symlinks for `cfg.link`, then `cfg.setup`. The project's tree, index, HEAD
 * and branches are only read. `links` lists the links made (they look untracked to git, so the caller must leave
 * them out of snapshots). On any failure the worktree is removed and the error rethrown; a setup that exits
 * non-zero is a RunRefused carrying its output.
 */
export async function createRunTree(
  root: string,
  runId: string,
  cfg: Pick<Config["worktree"], "link" | "setup">,
  opts: { setupTimeoutS: number; signal?: AbortSignal; at?: string; workspace?: WorkspaceTrees },
): Promise<{ path: string; notes: string[]; links: string[] }> {
  if (!RUN_ID.test(runId)) throw new RunRefused(`not a run id: ${runId}`);
  await assertTopLevel(root);
  if (!(await headCommit(root))) throw new RunRefused("this repository has no commits yet; make a first commit before running in a worktree");
  const notes: string[] = [];
  const wanted = cfg.link.map((l) => cleanLink(root, l));
  for (const l of wanted) {
    if (await isTracked(root, l)) throw new RunRefused(`worktree.link "${l}" is tracked by git; only ignored folders can be linked`);
  }

  // a member's worktree lives in the workspace's folder, so the member repo gets no .pairloop/ to exclude
  if (opts.at === undefined) await ensureExcludes(root);
  const path = opts.at ?? treePath(root, runId);
  const ws = opts.workspace ? { workspace: opts.workspace } : {};
  await mkdir(dirname(path), { recursive: true });
  // until its run exists, a hard exit removes it: a worktree with no run folder could never be discarded
  await addWorktree(root, path, { removeOnExit: true, ...ws });
  try {
    stopIf(opts.signal);
    await carryChanges(root, path, notes);
    stopIf(opts.signal);
    const links = await linkIgnored(root, path, wanted, notes);
    if (!cfg.setup) await unlinkedNote(root, wanted, notes);
    stopIf(opts.signal);
    if (cfg.setup) {
      const before = await trackedTree(path);
      const r = await runShell(cfg.setup, { cwd: path, timeoutMs: opts.setupTimeoutS * 1000, ...(opts.signal ? { signal: opts.signal } : {}) });
      stopIf(opts.signal);
      const out = boundedTail(r.output.trim());
      if (r.timedOut) throw new RunRefused(`worktree.setup timed out after ${opts.setupTimeoutS}s${out ? `:\n${out}` : ""}`);
      if (r.exitCode !== 0) throw new RunRefused(`worktree.setup exited with ${r.exitCode}${out ? `:\n${out}` : ""}`);
      notes.push(`setup ran: ${cfg.setup}`);
      if (out) notes.push(out);
      const touched = await pathsBetween(path, before, await trackedTree(path));
      if (touched.length) notes.push(`setup changed tracked files: ${touched.join(", ")}; the run starts after setup, so result.patch leaves these changes out`);
    }
    return { path, notes, links };
  } catch (e) {
    await removeWorktree(root, path, opts.workspace).catch(() => {});
    throw e;
  }
}

/** Copies one file or symlink from the project into the worktree; a link pointing outside the project is skipped with a note. */
async function copyEntry(root: string, path: string, rel: string, notes: string[]): Promise<void> {
  const from = join(root, rel);
  const to = join(path, rel);
  if (!inside(path, to)) throw new Error(`refusing to write ${to}: outside ${path}`);
  const st = await lstat(from).catch(() => null);
  if (!st) return; // vanished since the listing
  if (st.isSymbolicLink()) {
    const target = await readlink(from);
    const abs = resolve(dirname(from), target);
    if (!inside(await realpath(root), await realish(abs))) {
      notes.push(`skipped symlink ${rel}: it points outside the project`);
      return;
    }
    await mkdir(dirname(to), { recursive: true });
    await rm(to, { recursive: true, force: true });
    // an absolute target inside the project is rewritten to the same place in the worktree
    await symlink(isAbsolute(target) ? join(path, relative(root, abs)) : target, to);
  } else if (st.isFile()) {
    await mkdir(dirname(to), { recursive: true });
    await rm(to, { recursive: true, force: true });
    await copyFile(from, to);
    await chmod(to, st.mode & 0o777);
  } else {
    notes.push(`skipped ${rel}: not a regular file`);
  }
}

/** Tracked changes are copied as they are on disk (no patch, so diff and filter settings can't interfere), then untracked visible files. */
async function carryChanges(root: string, path: string, notes: string[]): Promise<void> {
  const changed = await changedSinceHead(root);
  // deletions first: a case-only rename lists the new name before the old one, and on a case-insensitive disk deleting afterwards would remove both
  for (const [status, rel] of changed) {
    if (status !== "D") continue;
    const to = join(path, rel);
    if (!inside(path, to)) throw new Error(`refusing to remove ${to}: outside ${path}`);
    await rm(to, { recursive: true, force: true });
  }
  for (const [status, rel] of changed) {
    if (status === "D") continue;
    if (rel.includes("\uFFFD")) notes.push(`skipped ${rel}: its name isn't valid UTF-8`);
    else await copyEntry(root, path, rel, notes);
  }
  for (const rel of await untrackedVisible(root)) {
    if (rel.endsWith("/")) notes.push(`skipped ${rel}: a nested repository`);
    else if (rel.includes("�")) notes.push(`skipped ${rel}: its name isn't valid UTF-8`);
    else await copyEntry(root, path, rel, notes);
  }
}

async function linkIgnored(root: string, path: string, links: string[], notes: string[]): Promise<string[]> {
  const present: string[] = [];
  for (const l of links) {
    if (await lstat(join(root, l)).then(() => true, () => false)) present.push(l);
    else notes.push(`link ${l}: not found in the project, skipped`);
  }
  const { ignored } = await ignoredAmong(root, present);
  const made: string[] = [];
  for (const l of present) {
    if (!ignored.has(l)) {
      notes.push(`link ${l}: not ignored by git, so it was not linked`);
      continue;
    }
    const to = join(path, l);
    await mkdir(dirname(to), { recursive: true });
    const isDir = (await lstat(join(root, l))).isDirectory();
    await symlink(join(root, l), to, process.platform === "win32" && isDir ? "junction" : undefined);
    made.push(l);
    notes.push(`linked ${l}`);
  }
  return made;
}

/** Names the project's nested node_modules that `links` leaves out: tests that need one fail in the worktree as if it weren't installed. */
async function unlinkedNote(root: string, links: string[], notes: string[]): Promise<void> {
  const left = (await nestedModules(root)).link.filter((d) => !links.includes(d));
  if (!left.length) return;
  const [it, names] = [left.length === 1 ? "it" : "them", left.length > 5 ? `${left.slice(0, 5).join(", ")} and ${left.length - 5} more` : left.join(", ")];
  notes.push(`not linked: ${names}. Tests that need ${it} can't run here; add ${it} to worktree.link`);
}

/** The run's folder and status.json exist: its worktree (`at` for a workspace member) is the run's result now, and a hard exit keeps it. */
export function keepRunTree(root: string, runId: string, at?: string): void {
  keepWorktree(at ?? treePath(root, runId));
}

/**
 * Removes a run's worktree and drops its registration only; refuses anything outside `.pairloop/worktrees/`, or, for a
 * workspace member, outside the workspace's worktrees folder. A linked folder is only unlinked, never emptied.
 */
export async function removeRunTree(root: string, runId: string, member?: { at: string; workspace: WorkspaceTrees }): Promise<void> {
  if (!RUN_ID.test(runId)) throw new Error(`refusing to remove a worktree for ${JSON.stringify(runId)}: not a run id`);
  if (member) await removeWorktree(root, member.at, member.workspace);
  else await removeWorktree(root, treePath(root, runId));
}

/** True while `path` is still a working tree of its own (the user may have deleted the folder or its `.git` file). */
export async function runTreeAlive(path: string): Promise<boolean> {
  const real = await realpath(path).catch(() => null);
  return real !== null && (await repoTopLevel(path)) === real;
}

/** The run ids with a folder under `.pairloop/worktrees/`: worktrees kept until apply or discard. */
export async function keptRunTrees(root: string): Promise<string[]> {
  const entries = await readdir(join(root, DIR, "worktrees"), { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory() && RUN_ID.test(e.name)).map((e) => e.name).sort();
}

/**
 * A test runner that scans dot-folders (vitest's default does) also runs every kept worktree's copy of the
 * tests. One line saying so when tests.command is set and kept worktrees exist, or null.
 */
export async function keptTreesWarning(root: string, testsCommand: string | null): Promise<string | null> {
  if (!testsCommand) return null;
  const n = (await keptRunTrees(root)).length;
  if (n === 0) return null;
  return `${n} kept worktree${n === 1 ? "" : "s"} under ${DIR}/worktrees; if your test runner scans dot-folders, exclude ${DIR} (docs/worktrees.md)`;
}

/** What status, resume, restore, apply and discard say when a run's worktree was removed by hand. */
export function treeGone(runId: string, gone?: { member: string; workspace: string }): string {
  if (!gone) return `the worktree for ${runId} is gone; discard the run: ${NAME} discard ${runId}`;
  return `the worktree of member ${gone.member} for ${runId} is gone; discard the run: ${NAME} discard ${runId}${workspaceArg(gone.workspace)}`;
}
