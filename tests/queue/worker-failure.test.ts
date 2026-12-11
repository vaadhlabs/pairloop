import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { removeLiveWorktreesSync } from "../../src/git/git.js";
import { workQueue } from "../../src/queue/worker.js";
import { addQueued, listQueued } from "../../src/queue/store.js";
import { readStatus } from "../../src/run/store.js";
import { PLAN, writeConfig } from "../commands/helpers.js";
import { makeRepo } from "../helpers/repo.js";
import { agents, barrier, until } from "./helpers.js";

// claiming an item can be made to throw, standing in for a disk error in the worker's own loop
const fault = vi.hoisted(() => ({ claim: false }));
vi.mock("../../src/queue/store.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/queue/store.js")>();
  return {
    ...real,
    claimQueued: async (...a: Parameters<typeof real.claimQueued>) => {
      if (fault.claim) throw new Error("the disk is on fire");
      return real.claimQueued(...a);
    },
  };
});

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  logs = [];
  fault.claim = false;
  await writeConfig(root, "parallel: { max: 3 }");
});
afterEach(async () => {
  removeLiveWorktreesSync();
  await repo.cleanup();
});

describe("queue worker failure", () => {
  it("worker: an error in its own loop interrupts its runs and returns only after they ended, lock held till then", async () => {
    await addQueued(root, "write the first file");
    await addQueued(root, "write the second file");
    const both = barrier(2);
    const lockAtEnd: boolean[] = [];
    // a hook that throws only fails the run it is in; keep it so the test can name it first
    const hookErrors: string[] = [];
    const recorded = async () => {
      const ids = await readdir(join(root, ".pairloop", "runs")).catch(() => [] as string[]);
      return ids.filter((id) => existsSync(join(root, ".pairloop", "runs", id, "status.json"))).length;
    };
    const workerLock = join(root, ".pairloop", "queue", "worker.lock");
    const code = await workQueue(root, {
      log: (m) => {
        logs.push(m);
        // a run's end line: the worker must still hold its lock here
        if (/interrupted; pairloop resume/.test(m)) lockAtEnd.push(existsSync(workerLock));
      },
      agents: agents(
        async (_t, role) => {
          if (role !== "planner") return;
          try {
            await both.arrive();
            // both runs are planning and recorded: a third prompt arrives and claiming it fails
            await until("both runs' status.json", recorded, 2);
          } catch (e) {
            hookErrors.push(e instanceof Error ? e.message : String(e));
            throw e;
          }
          if (fault.claim) return;
          fault.claim = true;
          await addQueued(root, "write the third file");
        },
        { output: PLAN, delayMs: 60_000 },
      ),
    });
    expect(hookErrors).toEqual([]);
    expect(code).toBe(1);
    expect(lockAtEnd).toEqual([true, true]);
    expect(existsSync(workerLock)).toBe(false);
    const ids = (await readdir(join(root, ".pairloop", "runs"))).sort();
    expect(ids).toHaveLength(2);
    for (const id of ids) expect((await readStatus(join(root, ".pairloop", "runs", id))).state).toBe("interrupted");
    expect(await readdir(join(root, ".pairloop", "locks"))).toEqual([]);
    expect(logs.join("\n")).toMatch(/queue: the disk is on fire; stopping the runs in progress/);
    // the two that ran left the queue; the third never started and still waits
    expect((await listQueued(root)).map((i) => [i.prompt, i.state])).toEqual([["write the third file", "waiting"]]);
  }, 60_000);
});
