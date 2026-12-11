import { cp, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DIR } from "../constants.js";
import { addWorktree, removeWorktree } from "../git/git.js";

/**
 * Runs `fn` in a throwaway detached worktree of HEAD at `path`, with the project's `.pairloop/rules/` copied in.
 * The worktree is removed afterwards whatever happens. A removal failure goes to `onCleanupError` when given;
 * otherwise it is thrown, unless `fn` already threw (that error wins).
 */
export async function withWorktree<T>(
  root: string,
  path: string,
  fn: (wt: string) => Promise<T>,
  opts: { onCleanupError?: (e: Error) => void } = {},
): Promise<T> {
  await mkdir(dirname(path), { recursive: true });
  await addWorktree(root, path);
  let failed = false;
  try {
    await cp(join(root, DIR, "rules"), join(path, DIR, "rules"), { recursive: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== "ENOENT") throw e;
    });
    return await fn(path);
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    try {
      await removeWorktree(root, path);
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      if (opts.onCleanupError) opts.onCleanupError(err);
      else if (!failed) throw err;
    }
  }
}
