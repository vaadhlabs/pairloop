import { describe, it, expect, afterEach } from "vitest";
import { readFile, readdir, mkdir, writeFile, access, utimes } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { DIR } from "../../src/constants.js";
import {
  createRun, readStatus, writeStatus, appendLog, acquireLock, latestRun, LockError, ParallelLimitError,
  type Status,
} from "../../src/run/store.js";

const roots: string[] = [];
async function tmp(): Promise<string> {
  const r = await mkdtemp(join(tmpdir(), "pairloop-store-"));
  roots.push(r);
  return r;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

function status(id: string): Status {
  return {
    id, prompt: "p", state: "running", step: "plan", round: 0, replans: 0,
    verdicts: [], snapshots: {}, started_at: "t0", updated_at: "t0", base_ref: "abc",
  };
}

describe("store", () => {
  it("createRun writes prompt.md", async () => {
    const root = await tmp();
    const { id, dir } = await createRun(root, "build a thing");
    expect(id).toMatch(/^\d{8}-\d{6}-[0-9a-f]{4}$/);
    expect(dir).toBe(join(root, DIR, "runs", id));
    expect(await readFile(join(dir, "prompt.md"), "utf8")).toBe("build a thing");
  });

  it("writeStatus is atomic", async () => {
    const root = await tmp();
    const { id, dir } = await createRun(root, "x");
    await writeStatus(dir, status(id));
    await writeStatus(dir, { ...status(id), round: 2 });
    const files = await readdir(dir);
    expect(files.filter((f) => f.includes("tmp"))).toEqual([]);
    expect((await readStatus(dir)).round).toBe(2);
  });

  it("appendLog appends one JSON line per entry", async () => {
    const root = await tmp();
    const { dir } = await createRun(root, "x");
    const e = { role: "builder", agent: "a", step: "build" as const, started: "s", ended: "e", exit: 0 };
    await appendLog(dir, e);
    await appendLog(dir, { ...e, exit: null, note: "n" });
    const lines = (await readFile(join(dir, "log.jsonl"), "utf8")).trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).exit)).toEqual([0, null]);
  });

  it("second acquireLock throws LockError with run id", async () => {
    const root = await tmp();
    const release = await acquireLock(root, "run-a");
    const err = await acquireLock(root, "run-b").catch((e) => e);
    expect(err).toBeInstanceOf(LockError);
    expect(err.runId).toBe("run-a");
    expect(err.message).toContain("run-a");
    await release();
  });

  it("stale lock from dead pid is taken over", async () => {
    const root = await tmp();
    await mkdir(join(root, DIR), { recursive: true });
    await writeFile(join(root, DIR, "lock"), JSON.stringify({ pid: 2 ** 22 + 12345, runId: "old" }));
    const release = await acquireLock(root, "new");
    expect(JSON.parse(await readFile(join(root, DIR, "lock"), "utf8")).runId).toBe("new");
    await release();
  });

  it("an empty lock with a fresh mtime is treated as held", async () => {
    const root = await tmp();
    await mkdir(join(root, DIR), { recursive: true });
    await writeFile(join(root, DIR, "lock"), "");
    await expect(acquireLock(root, "x")).rejects.toBeInstanceOf(LockError);
    expect(await readFile(join(root, DIR, "lock"), "utf8")).toBe("");
  });

  it("an old unparsable lock is taken over", async () => {
    const root = await tmp();
    const p = join(root, DIR, "lock");
    await mkdir(join(root, DIR), { recursive: true });
    await writeFile(p, "{\"pid\":");
    const old = new Date(Date.now() - 60_000);
    await utimes(p, old, old);
    const release = await acquireLock(root, "new");
    expect(JSON.parse(await readFile(p, "utf8")).runId).toBe("new");
    await release();
  });

  it("concurrent takeovers of a stale lock yield exactly one holder", async () => {
    const root = await tmp();
    await mkdir(join(root, DIR), { recursive: true });
    await writeFile(join(root, DIR, "lock"), JSON.stringify({ pid: 2 ** 22 + 12345, runId: "old" }));
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => acquireLock(root, `r${i}`)),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((r) => r.status === "rejected" && r.reason instanceof LockError)).toHaveLength(5);
  });

  it("release removes lock", async () => {
    const root = await tmp();
    const release = await acquireLock(root, "r");
    await release();
    await expect(access(join(root, DIR, "lock"))).rejects.toThrow();
    await (await acquireLock(root, "r2"))();
  });

  it("latestRun returns newest id", async () => {
    const root = await tmp();
    expect(await latestRun(root)).toBeNull();
    const runs = join(root, DIR, "runs");
    for (const id of ["20261210-090000-aaaa", "20261210-100000-bbbb", "20261209-235959-cccc"]) {
      await mkdir(join(runs, id), { recursive: true });
    }
    expect(await latestRun(root)).toBe("20261210-100000-bbbb");
  });
});

describe("worktree locks", () => {
  it("store: a worktree lock doesn't block the main lock or another worktree lock", async () => {
    const root = await tmp();
    const a = await acquireLock(root, "r1", { worktree: true, max: 2 });
    const main = await acquireLock(root, "main1");
    const b = await acquireLock(root, "r2", { worktree: true, max: 3 });
    await expect(readFile(join(root, DIR, "locks", "r1"), "utf8")).resolves.toContain("r1");
    await expect(acquireLock(root, "main2")).rejects.toBeInstanceOf(LockError);
    await a(); await main(); await b();
    expect(await readdir(join(root, DIR, "locks"))).toEqual([]);
  });

  it("store: max worktree locks refuse the next with the running ids", async () => {
    const root = await tmp();
    const a = await acquireLock(root, "r1", { worktree: true, max: 2 });
    const b = await acquireLock(root, "r2", { worktree: true, max: 2 });
    const err = await acquireLock(root, "r3", { worktree: true, max: 2 }).catch((e) => e);
    expect(err).toBeInstanceOf(ParallelLimitError);
    expect(err.running).toEqual(["r1", "r2"]);
    expect(await readdir(join(root, DIR, "locks"))).toEqual(["r1", "r2"]); // the refused run left nothing behind
    await a();
    const c = await acquireLock(root, "r3", { worktree: true, max: 2 });
    await b(); await c();
  });

  it("store: a dead pid's worktree lock doesn't count", async () => {
    const root = await tmp();
    await mkdir(join(root, DIR, "locks"), { recursive: true });
    await writeFile(join(root, DIR, "locks", "old"), JSON.stringify({ pid: 2 ** 22 + 12345, runId: "old" }));
    const a = await acquireLock(root, "r1", { worktree: true, max: 1 });
    expect(await readdir(join(root, DIR, "locks"))).toEqual(["r1"]);
    await a();
  });

  it("store: a worktree lock with no max uses parallel.max", async () => {
    const root = await tmp();
    const held = [await acquireLock(root, "r1", { worktree: true }), await acquireLock(root, "r2", { worktree: true })];
    await expect(acquireLock(root, "r3", { worktree: true })).rejects.toBeInstanceOf(ParallelLimitError);
    for (const h of held) await h();
  });
});
