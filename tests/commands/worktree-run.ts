import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { patchSince, snapshot, headCommit } from "../../src/git/git.js";
import { createRun, writeStatus, type Status } from "../../src/run/store.js";
import { createRunTree } from "../../src/worktree/tree.js";

/** A finished worktree run: its worktree holds `files`, result.patch is written when `patch` is true. */
export async function finishedRun(root: string, id: string, files: Record<string, string>, o: { patch?: boolean; state?: Status["state"] } = {}) {
  const tree = await createRunTree(root, id, { default: false, setup: null, link: [] }, { setupTimeoutS: 30 });
  const start = await snapshot(tree.path, id, "start", tree.links);
  const { dir } = await createRun(root, "p", id);
  for (const [f, c] of Object.entries(files)) {
    await mkdir(join(tree.path, f, ".."), { recursive: true });
    await writeFile(join(tree.path, f), c);
  }
  await snapshot(tree.path, id, "build", tree.links);
  if (o.patch !== false) await writeFile(join(dir, "result.patch"), await patchSince(tree.path, start, tree.links));
  const status: Status = {
    id, prompt: "p", state: o.state ?? "accepted", step: "done", round: 1, replans: 0, verdicts: ["accept"],
    snapshots: { start }, started_at: "2026-12-11T00:00:00Z", updated_at: "2026-12-11T00:01:00Z",
    base_ref: (await headCommit(root)) ?? "", worktree: tree.path, links: tree.links,
  };
  await writeStatus(dir, status);
  return { dir, tree: tree.path, status };
}

export const gitIn = (root: string, ...a: string[]) => execa("git", a, { cwd: root });
