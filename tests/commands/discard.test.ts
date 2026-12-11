import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discardCommand } from "../../src/commands/discard.js";
import { acquireLock, readStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";
import { finishedRun, gitIn } from "./worktree-run.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let out: string[];
const exists = (p: string) => access(p).then(() => true, () => false);
const refs = async (id: string) => (await gitIn(root, "for-each-ref", "--format=%(refname)", `refs/pairloop/${id}/`)).stdout;

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  out = [];
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repo.cleanup();
});

describe("discard", () => {
  it("discard: removes worktree and refs, keeps the run folder", async () => {
    const { tree, dir } = await finishedRun(root, "d1", { "out.txt": "x\n" });
    await finishedRun(root, "d1b", { "o.txt": "y\n" });
    expect(await refs("d1")).not.toBe("");
    expect(await discardCommand(root, "d1")).toBe(0);
    expect(await exists(tree)).toBe(false);
    expect(await refs("d1")).toBe("");
    expect(await refs("d1b")).not.toBe(""); // another run's refs stay
    expect(await exists(dir)).toBe(true);
    expect((await readStatus(dir)).state).toBe("discarded");
    expect((await gitIn(root, "worktree", "list", "--porcelain")).stdout).not.toContain("/d1\n");
  });

  it("discard: the kept result.patch is rebuilt from the worktree as it was when discarded", async () => {
    const { tree, dir } = await finishedRun(root, "d3", { "out.txt": "when the run ended\n" });
    await writeFile(join(tree, "out.txt"), "restored later\n");
    expect(await discardCommand(root, "d3")).toBe(0);
    const patch = await readFile(join(dir, "result.patch"), "utf8");
    expect(patch).toContain("+restored later");
    expect(patch).not.toContain("when the run ended");
  });

  it("discard: a worktree whose patch can't be rebuilt is still discarded, with a warning", async () => {
    const { tree, dir } = await finishedRun(root, "d9", { "out.txt": "x\n" });
    const status = await readStatus(dir);
    status.snapshots.start = "0".repeat(40); // a start snapshot git no longer has
    await writeFile(join(dir, "status.json"), JSON.stringify(status));
    expect(await discardCommand(root, "d9")).toBe(0);
    expect(out.join("\n")).toMatch(/couldn't rebuild result\.patch .*discarding anyway/);
    expect(await exists(tree)).toBe(false);
    expect((await readStatus(dir)).state).toBe("discarded");
  });

  it("discard: a missing worktree is fine", async () => {
    const { tree, dir } = await finishedRun(root, "d2", { "out.txt": "x\n" });
    await rm(tree, { recursive: true, force: true });
    expect(await discardCommand(root, "d2")).toBe(0);
    expect(await refs("d2")).toBe("");
    expect((await readStatus(dir)).state).toBe("discarded");
  });

  it("discard: a running run is refused", async () => {
    const { tree } = await finishedRun(root, "d3", { "out.txt": "x\n" });
    const release = await acquireLock(root, "d3", { worktree: true, max: 2 });
    try {
      expect(await discardCommand(root, "d3")).toBe(1);
      expect(await exists(tree)).toBe(true);
      expect(await refs("d3")).not.toBe("");
    } finally {
      await release();
    }
  });

  it("discard: an applied or discarded run is refused", async () => {
    await finishedRun(root, "d4", { "out.txt": "x\n" });
    expect(await discardCommand(root, "d4")).toBe(0);
    expect(await discardCommand(root, "d4")).toBe(1);
    expect(out.join("\n")).toContain("already discarded");
  });

  it("discard: bad run ids are refused; snapshot labels stay in status", async () => {
    expect(await discardCommand(root, "../x")).toBe(1);
    expect(await discardCommand(root, "*")).toBe(1);
    const { dir } = await finishedRun(root, "d5", { "out.txt": "x\n" });
    expect(await discardCommand(root, "d5")).toBe(0);
    expect(Object.keys((await readStatus(dir)).snapshots)).toEqual(["start"]);
  });
});
