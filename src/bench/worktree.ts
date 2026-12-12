import { cp, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { execa } from "execa";
import { DIR } from "../constants.js";
import { addBundleClone, addWorktree, removeBundleClone, removeWorktree } from "../git/git.js";
import type { BenchTask } from "./tasks.js";

/**
 * Runs `fn` in a throwaway tree of `task.base` (HEAD when the task names none) at `path`, with the project's
 * `.pairloop/rules/` copied in, and removes it afterwards whatever happens.
 * A task without hidden files gets a detached worktree. A task with hidden files gets a clone, outside the
 * repository, that holds only `base` and its history, so the agent can't read the hidden files, or the commit that has them, from git.
 * A removal failure goes to `onCleanupError` when given; otherwise it is thrown, unless `fn` already threw.
 */
export async function withTaskTree<T>(
  root: string,
  path: string,
  task: BenchTask,
  fn: (tree: string) => Promise<T>,
  opts: { onCleanupError?: (e: Error) => void } = {},
): Promise<T> {
  const base = task.base ?? "HEAD";
  const clone = task.hidden !== undefined;
  let tree = path;
  if (clone) tree = await addBundleClone(root, path, (await execa("git", ["rev-parse", "--verify", `${base}^{commit}`], { cwd: root })).stdout.trim());
  else {
    await mkdir(dirname(path), { recursive: true });
    await addWorktree(root, path, { ref: base });
  }
  let failed = false;
  try {
    await cp(join(root, DIR, "rules"), join(tree, DIR, "rules"), { recursive: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    return await fn(tree);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    try {
      await (clone ? removeBundleClone(root, tree) : removeWorktree(root, path));
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (opts.onCleanupError) opts.onCleanupError(err);
      else if (!failed) throw err;
    }
  }
}

/** Writes each hidden file, as it is at `hidden.from`, into `tree`, making folders as needed. */
export async function revealHidden(root: string, tree: string, hidden: { from: string; paths: string[] }): Promise<void> {
  for (const p of hidden.paths) {
    const rel = normalize(p);
    if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw new Error(`hidden path "${p}" is not inside the repository`);
    const { stdout } = await execa("git", ["show", `${hidden.from}:${p}`], { cwd: root, encoding: "buffer" });
    const dest = join(tree, rel);
    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, stdout);
  }
}
