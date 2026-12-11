import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreCommand } from "../../src/commands/restore.js";
import { statusCommand } from "../../src/commands/status.js";
import { snapshot } from "../../src/git/git.js";
import { acquireLock, createRun, writeStatus, type Status } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let out: string[];
const status = (id: string, o: Partial<Status> = {}): Status => ({
  id, prompt: "p", state: "stopped", reason: "escalated and still failing", step: "review", round: 2, replans: 0,
  verdicts: ["fix", "escalate"], snapshots: {}, started_at: "2026-12-10T00:00:00Z", updated_at: "2026-12-10T00:01:00Z",
  base_ref: "", ...o,
});

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repo.cleanup();
});

async function makeRunWithSnapshots(id: string) {
  const { dir } = await createRun(root, "p", id);
  await writeFile(join(root, "a.txt"), "one\n");
  const start = await snapshot(root, id, "start");
  await writeFile(join(root, "a.txt"), "two\n");
  const build = await snapshot(root, id, "build");
  await writeFile(join(root, "a.txt"), "three\n");
  const fix1 = await snapshot(root, id, "fix-1");
  await writeFile(join(root, "a.txt"), "two\n");
  await writeStatus(dir, status(id, { snapshots: { start, build, "fix-1": fix1 }, rounds: [{ round: 1, label: "build" }, { round: 2, label: "fix-1" }] }));
  await writeFile(join(dir, "plan.md"), "plan");
  await writeFile(join(dir, "review-1.json"), "{}");
  return dir;
}

describe("status", () => {
  it("status: shows latest run", async () => {
    await makeRunWithSnapshots("20261210-000000-aaaa");
    await makeRunWithSnapshots("20261210-000100-bbbb");
    expect(await statusCommand(root)).toBe(0);
    const text = out.join("\n");
    expect(text).toContain("20261210-000100-bbbb");
    expect(text).not.toContain("aaaa");
    expect(text).toMatch(/state: stopped/);
    expect(text).toMatch(/step: review/);
    expect(text).toMatch(/round: 2/);
    expect(text).toMatch(/verdicts: fix, escalate/);
    expect(text).toMatch(/reason: escalated and still failing/);
    expect(text).toMatch(/review-1\.json/);
  });

  it("status: a named run, an unknown run and no runs at all", async () => {
    expect(await statusCommand(root)).toBe(0);
    expect(out.join("\n")).toMatch(/no runs yet/);
    expect(await statusCommand(root, "nope")).toBe(1);
    await makeRunWithSnapshots("20261210-000000-aaaa");
    out.length = 0;
    expect(await statusCommand(root, "20261210-000000-aaaa")).toBe(0);
    expect(out.join("\n")).toContain("20261210-000000-aaaa");
  });
  it("status: a worktree run shows its worktree and patch", async () => {
    const id = "20261210-000000-cccc";
    const { dir } = await createRun(root, "p", id);
    const tree = join(root, ".pairloop", "worktrees", id);
    await mkdir(tree, { recursive: true });
    await execa("git", ["init", "-q"], { cwd: tree });
    await writeStatus(dir, status(id, { worktree: tree }));
    await writeFile(join(dir, "result.patch"), "");
    expect(await statusCommand(root, id)).toBe(0);
    let text = out.join("\n");
    expect(text).toContain(`worktree: ${tree}`);
    expect(text).toContain(`patch: ${join(dir, "result.patch")}`);
    expect(text).not.toMatch(/gone/);

    // deleted by hand: status says so instead of failing
    await rm(tree, { recursive: true, force: true });
    out.length = 0;
    expect(await statusCommand(root, id)).toBe(0);
    text = out.join("\n");
    expect(text).toContain(`worktree: ${tree} (gone; pairloop discard ${id} clears the run)`);
  });

  it("status: applied and discarded worktree runs say so, not that the worktree is gone", async () => {
    for (const state of ["applied", "discarded"] as const) {
      const id = `20261210-000000-${state === "applied" ? "dddd" : "eeee"}`;
      const { dir } = await createRun(root, "p", id);
      const tree = join(root, ".pairloop", "worktrees", id);
      await writeStatus(dir, status(id, { state, worktree: tree }));
      out.length = 0;
      expect(await statusCommand(root, id)).toBe(0);
      const text = out.join("\n");
      expect(text).toMatch(new RegExp(`state: ${state}`));
      expect(text).toContain(state === "applied" ? `worktree: ${tree} (applied; worktree removed)` : `worktree: ${tree} (discarded)`);
      expect(text).not.toMatch(/gone|rebuilt/);
      out.length = 0;
      expect(await restoreCommand(root, id, "start")).toBe(1);
      expect(out.join("\n")).toContain(`this run was ${state}`);
    }
  });
});

describe("restore", () => {
  it("restore: refused during active run", async () => {
    const id = "20261210-000000-aaaa";
    await makeRunWithSnapshots(id);
    const release = await acquireLock(root, id);
    try {
      expect(await restoreCommand(root, id, "start")).toBe(1);
      expect(out.join("\n")).toMatch(/another run is active/);
      expect(await readFile(join(root, "a.txt"), "utf8")).toBe("two\n");
    } finally {
      await release();
    }
  });

  it("restore: puts the snapshot back and keeps the tree it replaced", async () => {
    const id = "20261210-000000-aaaa";
    await makeRunWithSnapshots(id);
    await writeFile(join(root, "a.txt"), "three\n");
    expect(await restoreCommand(root, id, "start")).toBe(0);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("one\n");
    expect(out.join("\n")).toMatch(/before-restore/);
    const kept = (await execa("git", ["show", `refs/pairloop/${id}/before-restore:a.txt`], { cwd: root })).stdout;
    expect(kept).toBe("three");
    // and the lock is gone again
    expect(await restoreCommand(root, id, "before-restore")).toBe(0);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("three\n");
  });

  it("restore: an unknown label lists the available ones", async () => {
    const id = "20261210-000000-aaaa";
    await makeRunWithSnapshots(id);
    expect(await restoreCommand(root, id, "fix-9")).toBe(1);
    expect(out.join("\n")).toMatch(/no snapshot "fix-9".*build, fix-1, start/);
  });

  it("restore: an unknown run exits 1", async () => {
    await mkdir(join(root, ".pairloop"), { recursive: true });
    expect(await restoreCommand(root, "nope", "start")).toBe(1);
    expect(out.join("\n")).toMatch(/no run named nope/);
  });
});

describe("restore by round", () => {
  it("restore: a round number maps through the run's rounds", async () => {
    await makeRunWithSnapshots("20261210-000000-aaaa");
    expect(await restoreCommand(root, "20261210-000000-aaaa", "2")).toBe(0);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("three\n");
    expect(out.join("\n")).toContain("restored round 2 (fix-1)");
    out.length = 0;
    expect(await restoreCommand(root, "20261210-000000-aaaa", "1")).toBe(0);
    expect(await readFile(join(root, "a.txt"), "utf8")).toBe("two\n");
    expect(out.join("\n")).toContain("restored round 1 (build)");
    out.length = 0;
    expect(await restoreCommand(root, "20261210-000000-aaaa", "7")).toBe(1);
    expect(out.join("\n")).toContain("no round 7 in run 20261210-000000-aaaa; rounds: 1 (build), 2 (fix-1)");
  });

  it("status: lists snapshots with their round numbers", async () => {
    await makeRunWithSnapshots("20261210-000000-aaaa");
    expect(await statusCommand(root)).toBe(0);
    expect(out.join("\n")).toContain("snapshots: start, round 1 (build), round 2 (fix-1)");
  });
});
