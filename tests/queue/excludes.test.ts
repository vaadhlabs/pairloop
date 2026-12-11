import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureExcludes } from "../../src/git/git.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
beforeEach(async () => {
  repo = await makeRepo();
});
afterEach(async () => {
  await repo.cleanup();
});

const ignored = async (root: string, path: string) => (await execa("git", ["check-ignore", "-q", path], { cwd: root, reject: false })).exitCode === 0;

describe("excludes", () => {
  it("excludes: .pairloop/worktrees, locks and queue are excluded", async () => {
    const root = repo.root;
    await ensureExcludes(root);
    await ensureExcludes(root);
    for (const p of [".pairloop/worktrees/20261211-000000-abcd/x", ".pairloop/locks/20261211-000000-abcd", ".pairloop/queue/20261211-000000-abcd.json", ".pairloop/queue/worker.lock"]) {
      expect(await ignored(root, p), p).toBe(true);
    }
    expect(await ignored(root, ".pairloop/config.yaml")).toBe(false);
    const lines = (await readFile(join(root, ".git", "info", "exclude"), "utf8")).split("\n");
    expect(lines.filter((l) => l === ".pairloop/queue/")).toHaveLength(1);
    expect(lines.filter((l) => l === ".pairloop/worktrees/")).toHaveLength(1);
    expect(lines.filter((l) => l === ".pairloop/locks/")).toHaveLength(1);
  });

  it("excludes: a .pairloop/ line already there covers everything; nothing is added", async () => {
    const root = repo.root;
    const file = join(root, ".git", "info", "exclude");
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(file, "# mine\n.pairloop/\n");
    await ensureExcludes(root);
    expect(await readFile(file, "utf8")).toBe("# mine\n.pairloop/\n");
  });
});
