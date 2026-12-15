import { tmpdir, userInfo } from "node:os";
import { rm, mkdir, readFile, readdir, appendFile, writeFile, unlink, rmdir, realpath, copyFile, stat, lstat, utimes, chmod } from "node:fs/promises";
import { createHash, randomBytes } from "node:crypto";
import { basename, join, resolve, dirname, relative, isAbsolute, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { rmSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { execa } from "execa";
import { DIR, NAME } from "../constants.js";

// Everything under .pairloop/ is pairloop's own state; it never enters a snapshot,
// a diff or a restore, and it doesn't make the tree dirty.
const NOT_OWN = [":(exclude)" + DIR];

/**
 * Pathspecs that leave out .pairloop/ and, in a run worktree, the folders linked in from the project
 * (worktree.link). A link is a symlink git sees as untracked; it is never part of the run's work.
 */
function notOurs(links: readonly string[] = []): string[] {
  return [...NOT_OWN, ...links.map((l) => `:(exclude,literal)${l}`)];
}

const IDENTITY = {
  GIT_AUTHOR_NAME: NAME,
  GIT_AUTHOR_EMAIL: `${NAME}@localhost`,
  GIT_COMMITTER_NAME: NAME,
  GIT_COMMITTER_EMAIL: `${NAME}@localhost`,
};

async function git(root: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await execa("git", args, { cwd: root, env, stripFinalNewline: false });
  return stdout;
}

export async function isRepo(root: string): Promise<boolean> {
  try {
    return (await git(root, ["rev-parse", "--is-inside-work-tree"])).trim() === "true";
  } catch {
    return false;
  }
}

/** pairloop works on whole repos: paths from git are relative to the top level, so root must be it. */
export async function assertTopLevel(root: string): Promise<void> {
  const top = (await git(root, ["rev-parse", "--show-toplevel"])).trim();
  if ((await realpath(top)) !== (await realpath(root))) {
    throw new Error(`${root} is inside a git repository but is not its top level (${top}); run ${NAME} from the repository root`);
  }
}

/**
 * True when the working tree matches HEAD, as `uncommittedChanges` sees it.
 */
export async function isClean(root: string, links: readonly string[] = []): Promise<boolean> {
  return (await uncommittedChanges(root, links)).length === 0;
}

/**
 * The paths whose state differs from HEAD, sorted; empty when the tree is clean. Both checks count: git's own status
 * (which sees edits inside a submodule, where the snapshot tree only records the submodule's commit) and the tree
 * comparison snapshots use (which sees edits to files flagged assume-unchanged or skip-worktree, which status hides).
 * A `.gitignore` whose only change adds lines that ignore `.pairloop` (what `init` wrote before 0.1.2) is not a change.
 */
export async function uncommittedChanges(root: string, links: readonly string[] = []): Promise<string[]> {
  await assertTopLevel(root);
  const paths = new Set<string>();
  const status = (await git(root, ["status", "--porcelain", "-z", "--untracked-files=all", "--ignore-submodules=untracked", "--", ".", ...notOurs(links)])).split("\0");
  for (let i = 0; i < status.length; i++) {
    const entry = status[i]!;
    if (entry.length < 4) continue;
    paths.add(entry.slice(3));
    // a rename or copy is followed by the path it came from
    if (/[RC]/.test(entry.slice(0, 2))) paths.add(status[++i]!);
  }
  const head = (await headCommit(root)) ? await headTreeWithoutOwn(root) : (await execa("git", ["mktree"], { cwd: root, input: "" })).stdout.trim();
  await withTempIndex(root, async (env, seeded) => {
    const current = await workTree(root, env, seeded, links);
    if (current === head) return;
    for (const p of (await git(root, ["diff-tree", "-r", "-z", "--name-only", "--no-renames", head, current])).split("\0")) if (p) paths.add(p);
  });
  if (paths.has(".gitignore") && (await onlyOwnIgnoreLines(root))) paths.delete(".gitignore");
  return [...paths].sort();
}

/**
 * HEAD's tree without `.pairloop`, to compare with a working tree built the same way: a project that commits its
 * config and rules (as init now suggests) must not read as changed because the comparison leaves them out.
 */
async function headTreeWithoutOwn(root: string): Promise<string> {
  const top = await git(root, ["ls-tree", "-z", "HEAD"]);
  const entries = top.split("\0").filter(Boolean);
  const kept = entries.filter((e) => e.slice(e.indexOf("\t") + 1) !== DIR);
  if (kept.length === entries.length) return (await git(root, ["rev-parse", "HEAD^{tree}"])).trim();
  return (await execa("git", ["mktree", "-z"], { cwd: root, input: kept.map((e) => `${e}\0`).join("") })).stdout.trim();
}

/** Changed paths for a message: up to five, then how many more. */
export function listChanges(paths: readonly string[]): string {
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

/** The lines that ignore all of pairloop's folder, as `init` wrote them before 0.1.2 (or a person does). */
const OWN_IGNORE = new Set([DIR, `${DIR}/`, `/${DIR}`, `/${DIR}/`]);

/** True when `now` is `before` with only blank lines and lines ignoring `.pairloop` added. */
function addsOnlyOwnLines(before: string, now: string): boolean {
  const lines = (t: string) => t.split(/\r?\n/).filter((l) => l.trim() !== "");
  const was = lines(before);
  let i = 0;
  for (const l of lines(now)) {
    if (i < was.length && l === was[i]) i++;
    else if (!OWN_IGNORE.has(l.trim())) return false;
  }
  return i === was.length;
}

/**
 * True when the top-level `.gitignore` differs from HEAD only by lines that ignore `.pairloop`, in the index and on
 * disk alike. A new, untracked `.gitignore` holding only such lines counts too; a deleted one never does.
 */
async function onlyOwnIgnoreLines(root: string): Promise<boolean> {
  const show = (spec: string) => git(root, ["show", spec]).catch(() => null);
  const before = (await headCommit(root)) ? await show("HEAD:.gitignore") : null;
  const staged = (await git(root, ["ls-files", "--cached", "--", ".gitignore"])).trim() !== "";
  if (before !== null && !staged) return false;
  const onDisk = await readFile(join(root, ".gitignore"), "utf8").catch(() => null);
  if (onDisk === null) return false;
  if (staged) {
    const index = await show(":.gitignore");
    if (index === null || !addsOnlyOwnLines(before ?? "", index)) return false;
  }
  return addsOnlyOwnLines(before ?? "", onDisk);
}

const STALE_MS = 3600_000;

/** Removes temp indexes (and their locks) that a killed run left in the git dir more than an hour ago. */
export async function sweepTempIndexes(root: string): Promise<void> {
  const dir = dirname(await gitPath(root, "pairloop-tmp-index-x"));
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_MS;
  for (const name of names) {
    // the creation time is in the name: a live index copy carries the real index's old mtime, so mtime can't tell
    const m = /^pairloop-tmp-index-(?:(\d{10,})-)?[0-9a-f]+(\.lock)?$/.exec(name);
    if (!m) continue;
    const file = join(dir, name);
    try {
      // files from older versions have no time in the name; their mtime is all there is
      const born = m[1] ? Number(m[1]) : (await stat(file)).mtimeMs;
      if (born < cutoff) await rm(file, { force: true });
    } catch {
      // gone already, or not ours to remove
    }
  }
}

/** Absolute path of a file in the git dir (worktree-aware: a linked worktree has its own index). */
async function gitPath(root: string, name: string): Promise<string> {
  return resolve(root, (await git(root, ["rev-parse", "--git-path", name])).trim());
}

/**
 * A throwaway index in the git dir, seeded from a copy of the real index so git can trust its stat data
 * and skip re-reading unchanged files. `seeded` is false when the repo has no index yet.
 */
async function withTempIndex<T>(root: string, fn: (env: Record<string, string>, seeded: boolean) => Promise<T>): Promise<T> {
  const file = await gitPath(root, `pairloop-tmp-index-${Date.now()}-${randomBytes(6).toString("hex")}`);
  const real = await gitPath(root, "index");
  let seeded = false;
  try {
    await copyFile(real, file);
    // keep the real index's times so git's racy-entry check behaves exactly as it would on the real one
    const st = await stat(real);
    await utimes(file, st.atime, st.mtime);
    seeded = true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  try {
    if (seeded) await clearHiddenBits(root, { GIT_INDEX_FILE: file });
    return await fn({ GIT_INDEX_FILE: file }, seeded);
  } finally {
    await rm(file, { force: true });
    await rm(`${file}.lock`, { force: true });
  }
}

/**
 * `git add -A` skips entries flagged assume-unchanged or skip-worktree, so edits to them would be missing from
 * snapshots. Clears both flags in the throwaway copy only; the real index is never written. A skip-worktree
 * file that is absent from disk (sparse checkout) keeps its flag, otherwise `add -A` would read it as deleted.
 */
async function clearHiddenBits(root: string, env: Record<string, string>): Promise<void> {
  const listed = (await git(root, ["ls-files", "-v", "-z"], env)).split("\0").filter(Boolean);
  const paths: string[] = [];
  for (const entry of listed) {
    const tag = entry[0]!;
    const path = entry.slice(2);
    if (tag === "S" || tag === "s") {
      if (await lstat(resolve(root, path)).then(() => true, () => false)) paths.push(path);
    } else if (tag >= "a" && tag <= "z") {
      paths.push(path);
    }
  }
  if (paths.length === 0) return;
  // One flag per call: given together, git applies only one of them.
  for (const flag of ["--no-assume-unchanged", "--no-skip-worktree"]) {
    await execa("git", ["update-index", flag, "-z", "--stdin"], { cwd: root, env, input: paths.join("\0") + "\0" });
  }
}

/** Tree of the working tree (untracked included; ignored, .pairloop and linked folders left out), built in a throwaway index. */
async function workTree(root: string, env: Record<string, string>, seeded: boolean, links: readonly string[] = []): Promise<string> {
  // Tracked files that .gitignore matches (force-added) stay in, whether seeded from the index or HEAD.
  if (!seeded && (await headCommit(root))) await git(root, ["read-tree", "HEAD"], env);
  await git(root, ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", DIR, ...links.map((l) => `:(literal)${l}`)], env);
  await git(root, ["add", "-A", "--", ".", ...(await addExcludes(root, env, links))], env);
  return (await git(root, ["write-tree"], env)).trim();
}

/**
 * The exclude pathspecs for `git add -A`, without the ones git already ignores: add refuses a pathspec that names an
 * ignored path ("The following paths are ignored…"), and it skips ignored paths on its own anyway. So a project whose
 * .gitignore has `.pairloop/` (as init wrote it before 0.1.2), or ignores a linked `node_modules`, still snapshots.
 */
async function addExcludes(root: string, env: Record<string, string>, links: readonly string[]): Promise<string[]> {
  const paths = [DIR, ...links];
  const r = await execa("git", ["check-ignore", "-z", "--stdin"], { cwd: root, env, input: paths.join("\0") + "\0", reject: false, stripFinalNewline: false });
  // git can't say (a path beyond a symlink): keep every exclude, as before
  if (r.exitCode !== 0 && r.exitCode !== 1) return notOurs(links);
  const ignored = new Set(String(r.stdout).split("\0").filter(Boolean));
  return [...(ignored.has(DIR) ? [] : NOT_OWN), ...links.filter((l) => !ignored.has(l)).map((l) => `:(exclude,literal)${l}`)];
}

export async function headCommit(root: string): Promise<string | null> {
  try {
    return (await git(root, ["rev-parse", "--verify", "-q", "HEAD^{commit}"])).trim();
  } catch {
    return null;
  }
}

/** The checked-out branch's full ref name, or null on a detached HEAD. */
export async function currentBranch(root: string): Promise<string | null> {
  try {
    return (await git(root, ["symbolic-ref", "-q", "HEAD"])).trim() || null;
  } catch {
    return null;
  }
}

/** Where HEAD and the branch are now, to compare after each agent step. */
export async function headState(root: string): Promise<{ commit: string; branch: string | null }> {
  return { commit: (await headCommit(root)) ?? "", branch: await currentBranch(root) };
}

/** `<short sha> <subject>` of a commit. */
export async function describeCommit(root: string, rev: string): Promise<string> {
  return (await git(root, ["log", "-1", "--format=%h %s", rev])).trim();
}

/** The hidden ref a snapshot label is stored under. */
export function snapshotRef(runId: string, label: string): string {
  return `refs/pairloop/${runId}/${label}`;
}

/** Deletes every snapshot ref of one run (`refs/pairloop/<runId>/*`) and nothing else; returns how many went. */
export async function deleteRunRefs(root: string, runId: string): Promise<number> {
  const names = (await git(root, ["for-each-ref", "--format=%(refname)", `refs/pairloop/${runId}/`])).split("\n").filter(Boolean);
  if (names.length === 0) return 0;
  await execa("git", ["update-ref", "--stdin"], { cwd: root, input: names.map((n) => `delete ${n}\n`).join("") });
  return names.length;
}

/** The commit a ref names. */
export async function commitOf(root: string, ref: string): Promise<string> {
  return (await git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])).trim();
}

/** True when the repo has any snapshot ref of the run (`refs/pairloop/<runId>/*`). */
export async function hasRunRefs(root: string, runId: string): Promise<boolean> {
  return (await git(root, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/pairloop/${runId}/`])).trim() !== "";
}

export async function hasRef(root: string, ref: string): Promise<boolean> {
  try {
    await git(root, ["rev-parse", "--verify", "-q", `${ref}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export async function snapshot(root: string, runId: string, label: string, links: readonly string[] = []): Promise<string> {
  await assertTopLevel(root);
  const ref = snapshotRef(runId, label);
  await withTempIndex(root, async (env, seeded) => {
    const tree = await workTree(root, env, seeded, links);
    const head = await headCommit(root);
    const args = ["commit-tree", tree, ...(head ? ["-p", head] : []), "-m", `${NAME} snapshot ${label}`];
    const commit = (await git(root, args, IDENTITY)).trim();
    await git(root, ["update-ref", ref, commit]);
  });
  return ref;
}

/**
 * The diff from a snapshot to the working tree. `prefix` puts a folder in front of every path (`a/<prefix>/...`),
 * so a workspace member's diff reads with paths from the run's working folder.
 */
export async function diffSince(root: string, ref: string, links: readonly string[] = [], opts: { prefix?: string } = {}): Promise<string> {
  await assertTopLevel(root);
  return withTempIndex(root, async (env, seeded) => {
    const current = await workTree(root, env, seeded, links);
    const prefix = opts.prefix ? [`--src-prefix=a/${opts.prefix}/`, `--dst-prefix=b/${opts.prefix}/`] : [];
    return git(root, ["diff", "--no-color", "--no-ext-diff", ...prefix, `${ref}^{tree}`, current]);
  });
}

/** Tree of HEAD with tracked files as they are on disk; untracked files and .pairloop/ are left out. */
export async function trackedTree(root: string): Promise<string> {
  return withTempIndex(root, async (env, seeded) => {
    if (!seeded && (await headCommit(root))) await git(root, ["read-tree", "HEAD"], env);
    await git(root, ["add", "-u", "--", ".", ...NOT_OWN], env);
    return (await git(root, ["write-tree"], env)).trim();
  });
}

/** Paths that differ between two trees. */
export async function pathsBetween(root: string, a: string, b: string): Promise<string[]> {
  return (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", a, b])).split("\0").filter(Boolean);
}

/** `git diff --stat` between a snapshot and the working tree, with the same exclusions as diffSince. */
export async function diffStatSince(root: string, ref: string, links: readonly string[] = []): Promise<string> {
  await assertTopLevel(root);
  return withTempIndex(root, async (env, seeded) => {
    const current = await workTree(root, env, seeded, links);
    return (await git(root, ["diff", "--stat", "--no-color", "--no-ext-diff", `${ref}^{tree}`, current])).trimEnd();
  });
}

/**
 * A patch from a snapshot to the working tree that `git apply` takes in the project's own tree: binary, full
 * index lines, no renames, `a/` and `b/` prefixes whatever the user's diff settings say. Bytes, not text, so a
 * file in another encoding survives. Same exclusions as diffSince; empty when nothing changed.
 */
export async function patchSince(root: string, ref: string, links: readonly string[] = []): Promise<Uint8Array> {
  await assertTopLevel(root);
  return withTempIndex(root, async (env, seeded) => {
    const current = await workTree(root, env, seeded, links);
    const args = [
      "diff", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv",
      "--src-prefix=a/", "--dst-prefix=b/", `${ref}^{tree}`, current,
    ];
    const { stdout } = await execa("git", args, { cwd: root, encoding: "buffer", stripFinalNewline: false });
    return stdout;
  });
}

/**
 * Paths a model may be shown: tracked, or untracked and not ignored. `.pairloop/` is left out. Ignored files
 * (`.env`, `secrets/`) are never in this set; throws outside a git repository.
 */
export async function visibleFiles(root: string): Promise<Set<string>> {
  const out = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ".", ...NOT_OWN]);
  return new Set(out.split("\0").filter(Boolean));
}

/** Untracked files that are not ignored (the part of `visibleFiles` that isn't in HEAD's index); directories of nested repos end in "/". */
export async function untrackedVisible(root: string): Promise<string[]> {
  const out = await git(root, ["ls-files", "-z", "--others", "--exclude-standard", "--", ".", ...NOT_OWN]);
  return out.split("\0").filter(Boolean);
}

/** True when git tracks the path or anything under it. */
export async function isTracked(root: string, path: string): Promise<boolean> {
  return (await git(root, ["ls-files", "-z", "--cached", "--", path])).length > 0;
}

/** Tracked paths whose working-tree state differs from HEAD, as `[status, path]` (M, A, D, T; renames split). */
export async function changedSinceHead(root: string): Promise<Array<[string, string]>> {
  const f = (await git(root, ["diff", "HEAD", "--name-status", "-z", "--no-renames", "--no-ext-diff"])).split("\0").filter(Boolean);
  const out: Array<[string, string]> = [];
  for (let i = 0; i + 1 < f.length; i += 2) out.push([f[i]![0]!, f[i + 1]!]);
  return out;
}

/**
 * Which of these paths (they need not exist) a .gitignore rule would ignore, matched case-insensitively
 * (a case-insensitive disk treats `Secrets/` as `secrets/`). A path git refuses to check, because it lies
 * beyond a symbolic link, comes back in `unreachable` instead of failing the whole call.
 */
export async function ignoredAmong(root: string, paths: string[]): Promise<{ ignored: Set<string>; unreachable: Set<string> }> {
  const ignored = new Set<string>();
  const unreachable = new Set<string>();
  if (!paths.length) return { ignored, unreachable };
  const run = (list: string[]) =>
    execa("git", ["-c", "core.ignorecase=true", "check-ignore", "-z", "--stdin"], {
      cwd: root, input: list.join("\0") + "\0", reject: false, stripFinalNewline: false,
    });
  const take = (out: unknown) => { for (const x of String(out).split("\0").filter(Boolean)) ignored.add(x); };
  const r = await run(paths);
  if (r.exitCode === 0 || r.exitCode === 1) {
    take(r.stdout);
    return { ignored, unreachable };
  }
  if (!/symbolic link/i.test(r.stderr)) throw new Error(`git check-ignore failed: ${r.stderr}`);
  // one bad path fails the whole batch; ask about each on its own
  for (const p of paths) {
    const one = await run([p]);
    if (one.exitCode === 0 || one.exitCode === 1) take(one.stdout);
    else if (/symbolic link/i.test(one.stderr)) unreachable.add(p);
    else throw new Error(`git check-ignore failed: ${one.stderr}`);
  }
  return { ignored, unreachable };
}

/** The folders git ignores, with forward slashes and no closing one. What is inside an ignored folder isn't listed. */
export async function ignoredFolders(root: string): Promise<string[]> {
  const r = await execa("git", ["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"], { cwd: root, stripFinalNewline: false });
  return r.stdout.split("\0").filter((p) => p.endsWith("/")).map((p) => p.slice(0, -1));
}

/** Absolute path of the project's top-level directory for a working directory, or null outside a repo. */
export async function repoTopLevel(cwd: string): Promise<string | null> {
  try {
    return await realpath((await git(cwd, ["rev-parse", "--show-toplevel"])).trim());
  } catch {
    return null;
  }
}

/**
 * Puts a snapshot's tree back in the working tree. Only paths that differ are touched: files the snapshot
 * lacks are removed first, then changed and missing files are written. A file that can't be removed is
 * reported after everything else is done.
 */
export async function restore(root: string, ref: string, links: readonly string[] = []): Promise<void> {
  await assertTopLevel(root);
  await withTempIndex(root, async (env, seeded) => {
    const current = await workTree(root, env, seeded, links);
    const target = (await git(root, ["rev-parse", `${ref}^{tree}`])).trim();
    const fields = (await git(root, ["diff-tree", "-r", "-z", "--no-renames", "--name-status", target, current])).split("\0").filter(Boolean);
    const added: string[] = [];
    const differ: string[] = [];
    for (let i = 0; i + 1 < fields.length; i += 2) (fields[i] === "A" ? added : differ).push(fields[i + 1]!);

    const failed: string[] = [];
    for (const rel of added) {
      const abs = resolve(root, rel);
      try {
        await unlink(abs);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") failed.push(`${rel} (${code ?? (e as Error).message})`);
        continue;
      }
      for (let dir = dirname(abs); dir !== resolve(root) && dir.startsWith(resolve(root)); dir = dirname(dir)) {
        try {
          await rmdir(dir);
        } catch {
          break;
        }
      }
    }
    if (differ.length) {
      await git(root, ["read-tree", target], env);
      await execa("git", ["checkout-index", "-f", "-z", "--stdin"], { cwd: root, env, input: differ.join("\0") });
    }
    if (failed.length) throw new Error(`could not remove ${failed.join(", ")}; the rest of the snapshot was restored`);
  });
}

export async function ensureExcludes(root: string): Promise<void> {
  const common = resolve(root, (await git(root, ["rev-parse", "--git-common-dir"])).trim());
  const file = join(common, "info", "exclude");
  await mkdir(dirname(file), { recursive: true });
  const existing = await readFile(file, "utf8").catch(() => "");
  const have = new Set(existing.split(/\r?\n/).map((l) => l.trim()));
  // a line that already excludes all of .pairloop covers every entry below
  if ([DIR, `${DIR}/`, `/${DIR}`, `/${DIR}/`].some((l) => have.has(l))) return;
  const want = [`${DIR}/runs/`, `${DIR}/lock`, `${DIR}/locks/`, `${DIR}/bench/`, `${DIR}/worktrees/`, `${DIR}/queue/`].filter((l) => !have.has(l));
  if (want.length === 0) return;
  const lead = existing === "" || existing.endsWith("\n") ? "" : "\n";
  await appendFile(file, lead + want.join("\n") + "\n");
}

/**
 * What in the repo at `root` ignores `file` (a path relative to `root`), the way a line ignoring all of `.pairloop`
 * ignores the config: one of the repo's `.gitignore` files, its `info/exclude`, or nothing (null). Both keep the
 * file out of commits; a global excludes file is the user's own choice and is not counted.
 */
export async function ignoreSource(root: string, file: string): Promise<"gitignore" | "exclude" | null> {
  const out = await git(root, ["check-ignore", "-v", "--no-index", "--", file]).catch(() => "");
  const m = /^(.*?):\d+:(.*)\t/.exec(out);
  if (!m) return null;
  const [, source, pattern] = m;
  if (pattern!.startsWith("!")) return null;
  if (!isAbsolute(source!) && basename(source!) === ".gitignore") return "gitignore";
  return source!.replace(/\\/g, "/").endsWith("/info/exclude") ? "exclude" : null;
}

/** realpath of the nearest existing ancestor of `p`, with the missing tail appended. */
export async function realish(p: string): Promise<string> {
  const abs = p;
  try {
    return await realpath(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(await realish(parent), relative(parent, abs));
  }
}

/**
 * A workspace's file, its `<folder>/.pairloop/ws-<stem>/worktrees` and the repos that are its members: the one place
 * outside a repo where pairloop makes that repo's worktrees. The caller passes it from the workspace it read.
 */
export type WorkspaceTrees = { file: string; dir: string; repos: readonly string[] };

const inside = (base: string, p: string) => {
  const rel = relative(base, p);
  return !(rel === "" || rel.startsWith("..") || isAbsolute(rel));
};

const WORKSPACE_EXT = ".code-workspace";

/**
 * True when `ws.file` is a workspace file, `ws.dir` is exactly its worktrees folder
 * (`<dirname(file)>/.pairloop/ws-<stem>/worktrees`), `top` is one of its member repos, and `real` is a member tree's
 * place in it: `<dir>/<run id>/<member name>`, nothing shallower or deeper.
 */
async function inWorkspaceTrees(top: string, real: string, ws: WorkspaceTrees): Promise<boolean> {
  const name = basename(ws.file);
  if (!name.endsWith(WORKSPACE_EXT) || name === WORKSPACE_EXT) return false;
  if (!(await stat(ws.file).then((s) => s.isFile(), () => false))) return false;
  const file = await realpath(ws.file);
  const expected = join(dirname(file), DIR, `ws-${name.slice(0, -WORKSPACE_EXT.length)}`, "worktrees");
  const dir = await realish(resolve(ws.dir));
  if (dir !== (await realish(expected))) return false;
  const repos = await Promise.all(ws.repos.map((r) => realpath(r).catch(() => null)));
  if (!repos.includes(top) || !inside(dir, real)) return false;
  const parts = relative(dir, real).split(sep);
  return parts.length === 2 && parts.every((s) => s !== "" && s !== "." && s !== "..");
}

/**
 * Throws unless `path` is strictly inside `<repo top level>/.pairloop/bench/` or `<repo top level>/.pairloop/worktrees/`,
 * or, given `ws`, inside that workspace's worktrees folder when this repo is one of its members (the only places
 * pairloop makes worktrees); nothing is touched before this passes.
 * A relative path means relative to `root` (where every git call runs); the absolute path is returned for the caller to use.
 */
async function assertBenchPath(root: string, input: string, ws?: WorkspaceTrees): Promise<string> {
  const path = resolve(root, input);
  const top = await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
  const real = await realish(path);
  if (["bench", "worktrees"].some((sub) => inside(join(top, DIR, sub), real))) return path;
  if (ws && (await inWorkspaceTrees(top, real, ws))) return path;
  throw new Error(`refusing to touch worktree ${path}: it is not inside ${join(top, DIR, "bench")} or ${join(top, DIR, "worktrees")}${ws ? ` or the workspace's ${ws.dir}` : ""}`);
}

/**
 * Adds a detached worktree of HEAD (or `opts.ref`) at `path`; the repository's own tree, index and branches are untouched.
 * `removeOnExit` (default: only for bench worktrees) puts it in the set a hard exit removes. A run worktree is in
 * that set only until its run exists (`keepWorktree`); from then on it is the run's result and outlives the process.
 */
export async function addWorktree(root: string, input: string, opts: { removeOnExit?: boolean; workspace?: WorkspaceTrees; ref?: string } = {}): Promise<void> {
  const path = await assertBenchPath(root, input, opts.workspace);
  await git(root, ["worktree", "add", "--detach", path, opts.ref ?? "HEAD"]);
  if (!(opts.removeOnExit ?? path.split(/[\\/]/).join("/").includes(`/${DIR}/bench/`))) return;
  live.set(path, root);
  hookExit();
}

const CLONE_MARKER = ".pairloop-bench-clone";

/** The per-user folder name for hidden-task clones: the uid, or the user name where there is no uid (Windows). */
export function cloneRootName(): string {
  const u = userInfo();
  const who = u.uid >= 0 ? String(u.uid) : u.username.replace(/[^A-Za-z0-9._-]/g, "_");
  return `pairloop-bench-${who}`;
}

/**
 * Where hidden-task clones live: outside the repository, so `git -C ..` from inside a clone never reaches it, and in a
 * folder of this user's own (`<tmp>/pairloop-bench-<uid>`, mode 0700), so on a shared /tmp no one else can read the clones
 * or swap the folder for their own. An existing folder must be a real directory (not a symlink) owned by this user.
 * With `create` false a missing folder gives null instead of being made.
 */
async function cloneRoot(create: true): Promise<string>;
async function cloneRoot(create: false): Promise<string | null>;
async function cloneRoot(create: boolean): Promise<string | null> {
  const dir = join(await realpath(tmpdir()), cloneRootName());
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 });
  let st;
  try {
    st = await lstat(dir);
  } catch (e) {
    if (!create && (e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`refusing to use ${dir} for bench clones: it is not a plain directory`);
  const uid = userInfo().uid;
  if (uid >= 0 && st.uid !== uid) throw new Error(`refusing to use ${dir} for bench clones: it belongs to another user`);
  if (uid >= 0 && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
  return dir;
}

/** What the marker holds: a hash, never the path, so a shell in the clone can't read the repository's location from it. */
const repoHash = (top: string): string => createHash("sha256").update(top).digest("hex");

/** Hidden-task clones made by this process, and the temporary refs a bundle is cut from, for the exit-time clean-up. */
const liveClones = new Map<string, string>();
const liveBenchRefs = new Map<string, string>();

/**
 * True when `path` is `<tmp>/pairloop-bench-<uid>/<bench id>/<name>` and the bench folder's marker names `root`'s repository.
 * Only such folders are ever deleted.
 */
function ownedClone(path: string, repoTop: string): boolean {
  const parent = dirname(path);
  if (dirname(parent) !== join(realpathSync(tmpdir()), cloneRootName()) || basename(path) === "" || basename(path).includes("..")) return false;
  try {
    return readFileSync(join(parent, CLONE_MARKER), "utf8").trim() === repoHash(repoTop);
  } catch {
    return false;
  }
}

/**
 * Makes a standalone clone of `commit` for the bench task whose worktree would have been `input`
 * (`.pairloop/bench/<bench id>/wt-<n>`). The clone holds `commit` and its history and nothing else: no later commits,
 * no other branches, no remote. It lives outside the repository, at `<tmp>/pairloop-bench-<uid>/<bench id>/wt-<n>` (a 0700 folder of this user's), next to
 * a marker file holding a hash of the repository's path, so a shell run inside it can't walk up to the repo's own history.
 * A bundle cut from a temporary ref carries the history. HEAD is detached at `commit`; the clone has the source
 * repo's `user.name`/`user.email` (or pairloop's own identity when the repo sets none) and ignores `.pairloop`.
 * Returns the clone's path.
 */
export async function addBundleClone(root: string, input: string, commit: string): Promise<string> {
  const top = await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
  const id = basename(dirname(input));
  const name = basename(input);
  if (!/^wt-\d+$/.test(name) || id === "" || id.includes("..") || id === ".") throw new Error(`refusing to make a bench clone for ${input}`);
  const folder = join(await cloneRoot(true), id);
  const path = join(folder, name);
  const bundle = `${path}.bundle`;
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await writeFile(join(folder, CLONE_MARKER), `${repoHash(top)}\n`);
  const ref = `refs/${NAME}/bench/${randomBytes(8).toString("hex")}`;
  liveClones.set(path, top);
  liveBenchRefs.set(ref, root);
  hookExit();
  try {
    await git(root, ["update-ref", ref, commit]);
    try {
      await git(root, ["bundle", "create", bundle, ref]);
    } finally {
      await git(root, ["update-ref", "-d", ref]).catch(() => {});
      liveBenchRefs.delete(ref);
    }
    await git(root, ["clone", "--quiet", "--no-checkout", bundle, path]);
    await git(path, ["fetch", "--quiet", "origin", ref]);
    await git(path, ["remote", "remove", "origin"]);
    await rm(bundle, { force: true });
    const uname = (await git(root, ["config", "user.name"]).catch(() => "")).trim() || IDENTITY.GIT_AUTHOR_NAME;
    const email = (await git(root, ["config", "user.email"]).catch(() => "")).trim() || IDENTITY.GIT_AUTHOR_EMAIL;
    await git(path, ["config", "user.name", uname]);
    await git(path, ["config", "user.email", email]);
    await git(path, ["checkout", "--quiet", "--detach", commit]);
    await ensureExcludes(path);
    return path;
  } catch (e) {
    await removeBundleClone(root, path).catch(() => {});
    throw e;
  } finally {
    await rm(bundle, { force: true }).catch(() => {});
  }
}

/** Deletes a clone made by `addBundleClone`. Anything that isn't a marked clone of this repository under the tmp root is left alone. */
export async function removeBundleClone(root: string, path: string): Promise<void> {
  const top = await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
  liveClones.delete(path);
  if (!ownedClone(path, top)) throw new Error(`refusing to remove ${path}: it is not a pairloop bench clone of this repository`);
  await rm(path, { recursive: true, force: true });
  await rm(`${path}.bundle`, { force: true });
  const left = (await readdir(dirname(path)).catch(() => [])).filter((n) => n !== CLONE_MARKER);
  if (left.length === 0) await rm(dirname(path), { recursive: true, force: true });
}

/** Worktrees added by this process and not yet removed or kept, so a hard exit can still take them out. */
const live = new Map<string, string>();
let exitHooked = false;

/** Snapshot refs of runs that don't exist yet (no status.json), by repo and run id, so a hard exit can drop them too. */
const liveRefs = new Map<string, { root: string; runId: string }>();

function hookExit(): void {
  if (exitHooked) return;
  exitHooked = true;
  process.on("exit", removeLiveWorktreesSync);
}

/** Until keepRefs, a hard exit deletes `refs/pairloop/<runId>/*` in `root`: a run with no status.json could never be discarded. */
export function dropRefsOnExit(root: string, runId: string): void {
  liveRefs.set(`${root}\0${runId}`, { root, runId });
  hookExit();
}

/** The run exists now (or its refs are gone already): a hard exit leaves its refs in `root` alone. */
export function keepRefs(root: string, runId: string): void {
  liveRefs.delete(`${root}\0${runId}`);
}

/** Takes a worktree out of the hard-exit removal set: it is a run's result now. */
export function keepWorktree(path: string): void {
  live.delete(path);
}

/** A workspace member's worktree: `<folder>/.pairloop/ws-<stem>/worktrees/...`. */
const WS_TREES = new RegExp(`/${DIR.replace(/\./g, "\\.")}/ws-[^/]+/worktrees/`);

/**
 * Synchronous clean-up for process exit (second Ctrl-C skips the async removal). Only paths under `.pairloop/bench/`,
 * `.pairloop/worktrees/` or a workspace's `.pairloop/ws-<stem>/worktrees/` are touched; errors are ignored.
 */
export function removeLiveWorktreesSync(): void {
  for (const [path, root] of live) {
    live.delete(path);
    try {
      const p = path.split(/[\\/]/).join("/");
      if (!p.includes(`/${DIR}/bench/`) && !p.includes(`/${DIR}/worktrees/`) && !WS_TREES.test(p)) continue;
      try {
        execFileSync("git", ["worktree", "remove", "--force", path], { cwd: root, stdio: "ignore" });
      } catch {
        /* removed below */
      }
      rmSync(path, { recursive: true, force: true });
      dropRegistrationSync(root, path);
    } catch {
      /* nothing more can be done at exit */
    }
  }
  for (const [path, top] of liveClones) {
    liveClones.delete(path);
    try {
      if (ownedClone(path, top)) {
        rmSync(path, { recursive: true, force: true });
        rmSync(`${path}.bundle`, { force: true });
      }
    } catch {
      /* nothing more can be done at exit */
    }
  }
  for (const [ref, root] of liveBenchRefs) {
    liveBenchRefs.delete(ref);
    try {
      execFileSync("git", ["update-ref", "-d", ref], { cwd: root, stdio: "ignore" });
    } catch {
      /* nothing more can be done at exit */
    }
  }
  for (const [key, { root, runId }] of liveRefs) {
    liveRefs.delete(key);
    try {
      const names = execFileSync("git", ["for-each-ref", "--format=%(refname)", `refs/pairloop/${runId}/`], { cwd: root, stdio: ["ignore", "pipe", "ignore"] })
        .toString()
        .split("\n")
        .filter(Boolean);
      if (names.length) execFileSync("git", ["update-ref", "--stdin"], { cwd: root, input: names.map((n) => `delete ${n}\n`).join(""), stdio: ["pipe", "ignore", "ignore"] });
    } catch {
      /* nothing more can be done at exit */
    }
  }
}

/** Sync twin of `realish`: realpath of the nearest existing ancestor, missing tail appended. */
function realishSync(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    if (parent === abs) return abs;
    return join(realishSync(parent), relative(parent, abs));
  }
}

/** Both sides go through the nearest existing ancestor's realpath, so a symlinked parent (macOS /tmp) matches even when the folder is gone. */
function sameFolder(a: string, b: string): boolean {
  return realishSync(a) === realishSync(b);
}

function benchAdminDirs(commonDir: string, path: string): string[] {
  const base = join(commonDir, "worktrees");
  const found: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(base);
  } catch {
    return found;
  }
  for (const name of names) {
    try {
      const target = readFileSync(join(base, name, "gitdir"), "utf8").trim();
      // git >= 2.48 with worktree.useRelativePaths writes the gitdir relative to its admin dir
      const abs = resolve(join(base, name), target);
      if (sameFolder(dirname(abs), path)) found.push(join(base, name));
    } catch {
      /* not a worktree admin dir we can read; leave it alone */
    }
  }
  return found;
}

/** Deletes git's registration of the worktree at `path` (and only that one), whether or not its folder still exists. Never runs `git worktree prune`, which would also drop the user's own worktrees that are momentarily missing. */
async function dropRegistration(root: string, path: string): Promise<void> {
  const common = resolve(root, (await git(root, ["rev-parse", "--git-common-dir"])).trim());
  for (const dir of benchAdminDirs(common, path)) await rm(dir, { recursive: true, force: true });
}

function dropRegistrationSync(root: string, path: string): void {
  const out = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: root, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
  for (const dir of benchAdminDirs(resolve(root, out), path)) rmSync(dir, { recursive: true, force: true });
}

/** Removes worktrees under `.pairloop/bench/` that git still lists (left by a killed bench), and drops their registrations. Returns how many it removed. */
export async function sweepBenchWorktrees(root: string): Promise<number> {
  const top = await realpath((await git(root, ["rev-parse", "--show-toplevel"])).trim());
  const base = join(top, DIR, "bench");
  const listed = (await git(root, ["worktree", "list", "--porcelain"])).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => l.slice(9).trim());
  let n = 0;
  for (const p of listed) {
    const rel = relative(base, await realish(p));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) continue;
    await removeWorktree(root, p).catch(() => {});
    n++;
  }
  await sweepBundleClones(top);
  return n;
}

/**
 * What a killed bench leaves besides registered worktrees: clones under `<tmp>/pairloop-bench-<uid>/<bench id>/` whose marker
 * names this repository, and temporary bundle refs. Folders without this repository's marker are never touched.
 */
async function sweepBundleClones(top: string): Promise<void> {
  const base = await cloneRoot(false);
  for (const id of base ? await readdir(base).catch(() => []) : []) {
    const dir = join(base!, id);
    const marked = await readFile(join(dir, CLONE_MARKER), "utf8").then((t) => t.trim() === repoHash(top), () => false);
    if (marked) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  const refs = (await git(top, ["for-each-ref", "--format=%(refname)", `refs/${NAME}/bench/`]).catch(() => "")).split("\n").filter(Boolean);
  for (const r of refs) await git(top, ["update-ref", "-d", r]).catch(() => {});
}

/**
 * Removes a worktree (even with changes in it). If git refuses, the directory is deleted anyway and the
 * registration is dropped, so no stale entry stays in .git/worktrees; git's error is then rethrown.
 */
export async function removeWorktree(root: string, input: string, ws?: WorkspaceTrees): Promise<void> {
  const path = await assertBenchPath(root, input, ws);
  live.delete(path);
  let failure: unknown;
  try {
    await git(root, ["worktree", "remove", "--force", path]);
  } catch (e) {
    failure = e;
    await rm(path, { recursive: true, force: true }).catch(() => {});
  }
  try {
    await dropRegistration(root, path);
  } catch (e) {
    failure ??= e;
  }
  if (failure) throw failure;
}
