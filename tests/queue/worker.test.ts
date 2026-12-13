import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import type { Agent, AgentResult } from "../../src/agents/types.js";
import { removeLiveWorktreesSync } from "../../src/git/git.js";
import { addDaySpend } from "../../src/cost/limits.js";
import { addQueued, claimQueued, listQueued, markRunning, removeQueued } from "../../src/queue/store.js";
import { workQueue } from "../../src/queue/worker.js";
import { RunRefused } from "../../src/run/refused.js";
import { createRun, readStatus, writeStatus, type Status } from "../../src/run/store.js";
import { PLAN, writeConfig } from "../commands/helpers.js";
import { agents, barrier, deferred } from "./helpers.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];
const log = (m: string) => void logs.push(m);

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  logs = [];
  await writeConfig(root);
});

afterEach(async () => {
  removeLiveWorktreesSync();
  // no worker or run lock outlives the worker
  expect(existsSync(join(root, ".pairloop", "queue", "worker.lock"))).toBe(false);
  expect(await readdir(join(root, ".pairloop", "locks")).catch(() => [] as string[])).toEqual([]);
  expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  await repo.cleanup();
});

/** Resolves once `test` holds, checking every 20 ms; fails after 15 s. */
async function until(test: () => boolean): Promise<void> {
  const end = Date.now() + 15_000;
  while (!test()) {
    if (Date.now() > end) throw new Error("condition never held");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const locks = async () => (await readdir(join(root, ".pairloop", "locks")).catch(() => [] as string[])).filter((n) => !n.includes("."));
const runIds = async () => (await readdir(join(root, ".pairloop", "runs")).catch(() => [] as string[])).sort();
const states = async () => Promise.all((await runIds()).map(async (id) => (await readStatus(join(root, ".pairloop", "runs", id))).state));
const refs = async (id: string) => (await execa("git", ["for-each-ref", "--format=%(refname)", `refs/pairloop/${id}/`], { cwd: root })).stdout.split("\n").filter(Boolean);

describe("queue worker", () => {
  it("worker: warns once about a login role, and refuses it under unattended.require_api_key", async () => {
    await addQueued(root, "one");
    expect(await workQueue(root, { log, agents: agents() })).toBe(0);
    const tail = "; unattended runs should use an API key (auth: api_key) — see docs/config.md";
    expect(logs.filter((l) => l.includes(" login;"))).toEqual([
      `queue: roles.planner uses your claude-code login${tail}`,
      `queue: roles.implementer uses your codex login${tail}`,
      `queue: roles.reviewer uses your claude-code login${tail}`,
    ]);

    logs = [];
    await writeConfig(root, "unattended: { require_api_key: true }");
    await addQueued(root, "two");
    await expect(workQueue(root, { log, agents: agents() })).rejects.toThrow("roles.planner uses a login; unattended.require_api_key is on");
    expect((await listQueued(root)).map((i) => i.state)).toEqual(["waiting"]);
    expect(await runIds()).toHaveLength(1);
  });

  it("worker: at the day cap nothing starts and every item stays waiting", async () => {
    await writeConfig(root, "limits: { day_usd: 1 }");
    await addDaySpend(join(root, ".pairloop"), 1.25);
    for (const p of ["one", "two", "three"]) await addQueued(root, p);
    let called = 0;
    const code = await workQueue(root, { log, agents: agents(() => void called++) });
    expect(code).toBe(3);
    expect(called).toBe(0);
    expect(logs).toContain("queue: stopped: today's spend cap is reached ($1.25 of the $1.00 day cap); raise limits.day_usd or run the queue tomorrow");
    expect(logs.filter((l) => l.startsWith("queue: stopped:"))).toHaveLength(1);
    expect((await listQueued(root)).map((i) => [i.prompt, i.state])).toEqual([["one", "waiting"], ["two", "waiting"], ["three", "waiting"]]);
    expect(await runIds()).toEqual([]);
    expect(logs.join("\n")).toContain("Queue stopped before any run began; 3 items still waiting.");
  });

  it("worker: a run that reaches the day cap stops the queue there, and the items after it stay waiting", async () => {
    process.env.PAIRLOOP_QUEUE_CAP_KEY = "sk-test";
    try {
      await writeConfig(root, "limits: { day_usd: 1 }\nparallel: { max: 1 }");
      const cfg = join(root, ".pairloop", "config.yaml");
      await writeFile(cfg, (await readFile(cfg, "utf8")).replace("planner: { agent: claude-code }", "planner: { agent: claude-code, auth: api_key, api_key_env: PAIRLOOP_QUEUE_CAP_KEY }"));
      for (const p of ["one", "two", "three"]) await addQueued(root, p);
      const a = agents();
      const planner = a.planner!;
      // each plan costs $1.10 in cash, so the first run passes the cap and stops before its build
      a.planner = { name: "fake", run: async (t) => ({ ...(await planner.run(t)), costUsd: 1.1 }) };
      expect(await workQueue(root, { log, agents: a })).toBe(3);
      expect(await states()).toEqual(["stopped"]);
      expect(logs.some((l) => l.startsWith("queue: stopped: today's spend cap is reached ($1.10 of the $1.00 day cap)"))).toBe(true);
      expect((await listQueued(root)).map((i) => [i.prompt, i.state])).toEqual([["two", "waiting"], ["three", "waiting"]]);
    } finally {
      delete process.env.PAIRLOOP_QUEUE_CAP_KEY;
    }
  });

  it("worker: an unset key variable stops the run before any agent runs", async () => {
    await writeConfig(root, "");
    const cfg = join(root, ".pairloop", "config.yaml");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("planner: { agent: claude-code }", "planner: { agent: claude-code, auth: api_key, api_key_env: PAIRLOOP_TEST_NO_SUCH_KEY }"));
    await addQueued(root, "one");
    let called = 0;
    const code = await workQueue(root, { log, agents: agents(() => void called++) });
    expect(called).toBe(0);
    expect(code).toBe(1);
    expect(logs.join("\n")).toContain("roles.planner: auth api_key needs the variable PAIRLOOP_TEST_NO_SUCH_KEY, which is not set");
    expect((await listQueued(root)).map((i) => i.state)).toEqual(["waiting"]);
  });

  it("worker: two items with max 2 run at once (both started before either ends) and both finish", async () => {
    await addQueued(root, "write the first file");
    await addQueued(root, "write the second file");
    const both = barrier(2);
    let ended = 0;
    let endedBeforeBoth = false;
    const code = await workQueue(root, {
      log,
      agents: agents(async (_t, role) => {
        if (role === "planner") {
          if (ended > 0) endedBeforeBoth = true;
          await both.arrive();
        }
        if (role === "reviewer") ended++;
      }),
    });
    expect(both.reached).toBe(true);
    expect(endedBeforeBoth).toBe(false);
    expect(code).toBe(0);
    expect(await states()).toEqual(["accepted", "accepted"]);
    expect(await listQueued(root)).toEqual([]);
    expect(logs.join("\n")).toMatch(/Queue done: 2 runs, 2 accepted\./);
  });

  it("worker: three items with max 2 never run three at once", async () => {
    for (const p of ["write file one", "write file two", "write file three"]) await addQueued(root, p);
    let most = 0;
    const code = await workQueue(root, {
      log,
      agents: agents(async () => {
        most = Math.max(most, (await locks()).length);
        await new Promise((r) => setTimeout(r, 150));
        most = Math.max(most, (await locks()).length);
      }),
    });
    expect(code).toBe(0);
    expect(most).toBe(2);
    expect(await states()).toEqual(["accepted", "accepted", "accepted"]);
    expect(await listQueued(root)).toEqual([]);
  });

  it("worker: separate locks, snapshot refs and logs per run", async () => {
    await addQueued(root, "write the first file");
    await addQueued(root, "write the second file");
    const both = barrier(2);
    let held: string[] = [];
    const lockOwners: number[] = [];
    const code = await workQueue(root, {
      log,
      agents: agents(async (_t, role) => {
        if (role !== "planner") return;
        await both.arrive();
        held = await locks();
        for (const l of held) lockOwners.push((JSON.parse(await readFile(join(root, ".pairloop", "locks", l), "utf8")) as { pid: number }).pid);
      }),
    });
    expect(code).toBe(0);
    const ids = await runIds();
    expect(ids).toHaveLength(2);
    // while both planned, each held its own lock
    expect([...held].sort()).toEqual(ids);
    expect(lockOwners.every((p) => p === process.pid)).toBe(true);
    for (const id of ids) {
      expect(await refs(id)).toContain(`refs/pairloop/${id}/start`);
      expect((await readFile(join(root, ".pairloop", "runs", id, "log.jsonl"), "utf8")).trim().split("\n").length).toBeGreaterThanOrEqual(3);
      expect(await readFile(join(root, ".pairloop", "worktrees", id, "out.txt"), "utf8")).toBe("hello\n");
      // every line of a run carries its short id
      const tag = `[${id.slice(-4)}]`;
      expect(logs.some((l) => l.startsWith(`${tag} started ${id}`))).toBe(true);
      expect(logs.some((l) => l.startsWith(`${tag} [plan]`) || l.startsWith(`${tag} [worktree]`))).toBe(true);
    }
    expect(existsSync(join(root, "out.txt"))).toBe(false);
  });

  it("worker: a second worker is refused", async () => {
    await addQueued(root, "write the first file");
    const entered = deferred();
    const go = deferred();
    const first = workQueue(root, {
      log,
      agents: agents(async (_t, role) => {
        if (role !== "planner") return;
        entered.resolve();
        await go.promise;
      }),
    });
    await entered.promise;
    await expect(workQueue(root, { log })).rejects.toBeInstanceOf(RunRefused);
    await expect(workQueue(root, { log })).rejects.toThrow(/another queue worker/);
    go.resolve();
    expect(await first).toBe(0);
  });

  it("worker: abort ends running runs interrupted, releases locks, keeps worktrees, leaves waiting items queued", async () => {
    for (const p of ["write file one", "write file two", "write file three"]) await addQueued(root, p);
    const third = (await listQueued(root))[2]!;
    const ac = new AbortController();
    const both = barrier(2);
    const code = await workQueue(root, {
      log,
      signal: ac.signal,
      agents: agents(
        async (_t, role) => {
          if (role !== "planner") return;
          await both.arrive();
          ac.abort();
        },
        { output: PLAN, delayMs: 60_000 },
      ),
    });
    expect(code).toBe(1);
    const ids = await runIds();
    expect(ids).toHaveLength(2);
    expect(await states()).toEqual(["interrupted", "interrupted"]);
    for (const id of ids) expect(existsSync(join(root, ".pairloop", "worktrees", id))).toBe(true);
    expect(await locks()).toEqual([]);
    const left = await listQueued(root);
    expect(left.map((i) => [i.id, i.state])).toEqual([[third.id, "waiting"]]);
    expect(logs.join("\n")).toMatch(/Queue stopped: 2 runs, 2 interrupted; 1 item still waiting\./);
  });

  it("worker: a failed run doesn't stop the others", async () => {
    await addQueued(root, "explode during planning please");
    await addQueued(root, "write the second file");
    await addQueued(root, "write the third file");
    const code = await workQueue(root, {
      log,
      agents: agents((_t, role, prompt) => {
        if (role === "planner" && prompt.includes("explode")) throw new Error("boom");
      }),
    });
    expect(code).toBe(1);
    expect((await states()).sort()).toEqual(["accepted", "accepted", "error"]);
    expect(await listQueued(root)).toEqual([]);
  });

  it("worker: a stopped run makes the exit code 3", async () => {
    await addQueued(root, "write the first file");
    const ask = JSON.stringify({ verdict: "ask_human", summary: "needs a decision", findings: [] });
    const a = agents();
    a.reviewer = { name: "fake", run: (task) => new FakeAgent([{ output: ask }]).run(task) };
    expect(await workQueue(root, { log, agents: a })).toBe(3);
    expect(await states()).toEqual(["stopped"]);
  });

  it("worker: a bad file in the queue is skipped with one note; the good items run", async () => {
    await addQueued(root, "write the first file");
    await writeFile(join(root, ".pairloop", "queue", "20261211-000000-0bad.json"), "{not json");
    await addQueued(root, "write the second file");
    const skipped: string[] = [];
    expect((await listQueued(root, { onSkip: (n) => skipped.push(n) })).map((i) => i.prompt)).toEqual(["write the first file", "write the second file"]);
    expect(skipped).toEqual(["20261211-000000-0bad.json"]);
    expect(await workQueue(root, { log, agents: agents() })).toBe(0);
    expect(await states()).toEqual(["accepted", "accepted"]);
    expect(logs.filter((l) => l.startsWith("queue: skipped .pairloop/queue/20261211-000000-0bad.json:"))).toHaveLength(1);
    // the bad file is left for the user to look at
    expect(existsSync(join(root, ".pairloop", "queue", "20261211-000000-0bad.json"))).toBe(true);
  });

  it("worker: while it waits for a slot the items stay waiting and removable; abort then ends it with nothing started", async () => {
    await writeConfig(root, "parallel: { max: 1 }");
    await mkdir(join(root, ".pairloop", "locks"), { recursive: true });
    const other = join(root, ".pairloop", "locks", "20261211-000000-ffff");
    await writeFile(other, JSON.stringify({ pid: process.pid, runId: "20261211-000000-ffff" }));
    const a = await addQueued(root, "write the first file");
    const b = await addQueued(root, "write the second file");
    const ac = new AbortController();
    const work = workQueue(root, { log, signal: ac.signal, agents: agents() });
    await until(() => logs.some((l) => l === "queue: waiting for a free slot: 1 other worktree run is running (parallel.max is 1): 20261211-000000-ffff"));
    expect((await listQueued(root)).map((i) => [i.id, i.state])).toEqual([
      [a.id, "waiting"],
      [b.id, "waiting"],
    ]);
    expect(await removeQueued(root, a.id)).toBe(true);
    ac.abort();
    expect(await work).toBe(1);
    expect(await runIds()).toEqual([]);
    expect((await listQueued(root)).map((i) => [i.id, i.state])).toEqual([[b.id, "waiting"]]);
    expect(logs.at(-1)).toBe("Queue stopped before any run began; 1 item still waiting.");
    await rm(other);
  });

  it("worker: an item whose setup fails goes back to waiting and this worker skips it", async () => {
    await writeConfig(root, 'worktree: { setup: "node -e \\"process.exit(3)\\"" }');
    const item = await addQueued(root, "write the first file");
    expect(await workQueue(root, { log, agents: agents() })).toBe(1);
    expect((await listQueued(root)).map((i) => [i.id, i.state, i.run_id])).toEqual([[item.id, "waiting", undefined]]);
    expect(await runIds()).toEqual([]);
    expect(await readdir(join(root, ".pairloop", "worktrees")).catch(() => [])).toEqual([]);
    const text = logs.join("\n");
    expect(text).toMatch(new RegExp(`could not start: worktree.setup exited with 3; ${item.id} stays in the queue`));
    expect(text).toMatch(/Queue done: 1 run, 1 not started; 1 item still waiting\./);
  });

  it("worker: an empty queue exits 0 at once", async () => {
    expect(await workQueue(root, { log })).toBe(0);
    expect(logs).toContain("The queue is empty.");
  });

  it("worker: another process's worktree runs filling parallel.max make an item wait, then it runs", async () => {
    // a live worktree run from elsewhere (this pid is alive): with max 2 there is room for one of ours
    await mkdir(join(root, ".pairloop", "locks"), { recursive: true });
    const other = join(root, ".pairloop", "locks", "20261211-000000-ffff");
    await writeFile(other, JSON.stringify({ pid: process.pid, runId: "20261211-000000-ffff" }));
    await addQueued(root, "write the first file");
    await addQueued(root, "write the second file");
    const waited = new Promise<void>((resolve) => {
      const t = setInterval(() => {
        if (logs.some((l) => /waiting for a free slot: \d other worktree runs? (is|are) running \(parallel\.max is 2\): .*20261211-000000-ffff/.test(l))) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
    const work = workQueue(root, { log, agents: agents() });
    await waited;
    await rm(other);
    expect(await work).toBe(0);
    expect(await states()).toEqual(["accepted", "accepted"]);
  }, 20_000);

  it("worker: items left running by a dead worker: a recorded run leaves the queue, an unstarted one waits again", async () => {
    // no live lock and no run folder: claimed, then the worker died before the run began
    const unstarted = await addQueued(root, "write the first file");
    await claimQueued(root, unstarted);
    await markRunning(root, unstarted, "20261211-000000-aaaa");
    // a recorded run: resumable, so the prompt must not run twice
    const ran = await addQueued(root, "write the second file");
    await claimQueued(root, ran);
    await markRunning(root, ran, "20261211-000000-bbbb");
    const { dir } = await createRun(root, ran.prompt, "20261211-000000-bbbb");
    const status: Status = {
      id: "20261211-000000-bbbb", prompt: ran.prompt, state: "running", step: "plan", round: 0, replans: 0, verdicts: [],
      snapshots: {}, started_at: "2026-12-11T00:00:00Z", updated_at: "2026-12-11T00:00:00Z", base_ref: "",
    };
    await writeStatus(dir, status);

    const code = await workQueue(root, { log, agents: agents() });
    expect(code).toBe(0);
    expect(await listQueued(root)).toEqual([]);
    const text = logs.join("\n");
    expect(text).toMatch(new RegExp(`${ran.id} ran as 20261211-000000-bbbb.*pairloop resume 20261211-000000-bbbb`));
    expect(text).toMatch(new RegExp(`${unstarted.id} was claimed by a worker that stopped before its run began; it waits again`));
    // the unstarted prompt ran now; the recorded one was left for resume
    const ids = await runIds();
    expect(ids).toHaveLength(2);
    expect((await readStatus(join(root, ".pairloop", "runs", "20261211-000000-bbbb"))).state).toBe("running");
  });

  it("worker: an item still running under a live lock is left alone", async () => {
    const item = await addQueued(root, "write the first file");
    await claimQueued(root, item);
    await markRunning(root, item, "20261211-000000-cccc");
    await mkdir(join(root, ".pairloop", "locks"), { recursive: true });
    const lock = join(root, ".pairloop", "locks", "20261211-000000-cccc");
    await writeFile(lock, JSON.stringify({ pid: process.pid, runId: "20261211-000000-cccc" }));
    expect(await workQueue(root, { log, agents: agents() })).toBe(0);
    expect((await listQueued(root)).map((i) => [i.id, i.state, i.run_id])).toEqual([[item.id, "running", "20261211-000000-cccc"]]);
    expect(logs.join("\n")).toMatch(/is still running as 20261211-000000-cccc; left as it is/);
    await rm(lock);
  });
});

describe("queue worker at a usage limit", () => {
  /** What a tool's preset reports when its plan's usage limit was reached. */
  const limitResult = (resetsAt?: string): AgentResult => ({
    ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "", durationMs: 1,
    error: "usage limit reached", limit: { message: "usage limit reached", ...(resetsAt ? { resetsAt } : {}) },
  });
  /** Polls `test` on the (fake, still moving) clock; fails after about 1500 tries. */
  async function poll(test: () => boolean | Promise<boolean>): Promise<void> {
    for (let i = 0; i < 1500; i++) {
      if (await test()) return;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("condition never held");
  }
  const holds = () => logs.filter((l) => l.startsWith("queue: starting nothing new until")).length;
  const MIN = 60_000;

  beforeEach(() => {
    // the clock still moves on its own, so git and the runs work as usual; a test jumps it past a reset
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the queue waits for the reset, resumes the paused run, then takes new items", async () => {
    await addQueued(root, "pause on the first file");
    await addQueued(root, "write the second file");
    await addQueued(root, "write the third file");
    const second = deferred();
    const a = agents(async (_t, role, prompt) => {
      if (role === "planner" && prompt.includes("second")) await second.promise;
    });
    const resetsAt = new Date(Date.now() + 60 * MIN).toISOString();
    const implementer = a.implementer!;
    let limited = 0;
    a.implementer = {
      name: "fake",
      async run(task) {
        const prompt = await readFile(join(task.runDir, "prompt.md"), "utf8");
        return prompt.includes("pause") && limited++ === 0 ? limitResult(resetsAt) : implementer.run(task);
      },
    } satisfies Agent;
    const work = workQueue(root, { log, agents: a });
    await poll(() => holds() === 1);
    expect(logs.some((l) => / paused: fake says its usage limit was reached$/.test(l))).toBe(true);
    // the run already going carries on while the queue waits
    second.resolve();
    await poll(() => logs.some((l) => / accepted; pairloop apply /.test(l)));
    await vi.advanceTimersByTimeAsync(58 * MIN);
    expect(await runIds()).toHaveLength(2);
    expect((await listQueued(root)).map((i) => i.prompt)).toEqual(["write the third file"]);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    expect(await work).toBe(0);
    expect(await states()).toEqual(["accepted", "accepted", "accepted"]);
    const resumed = logs.findIndex((l) => l.includes(" resuming ") && l.endsWith(" after its usage limit"));
    const third = logs.findIndex((l) => l.includes(" started ") && l.endsWith("write the third file"));
    expect(resumed).toBeGreaterThan(-1);
    expect(third).toBeGreaterThan(resumed);
    expect(logs.join("\n")).toMatch(/Queue done: 3 runs, 3 accepted\./);
  });

  it("three pauses in a row stop the queue", async () => {
    await writeConfig(root, "parallel: { max: 1 }");
    await addQueued(root, "pause every time");
    await addQueued(root, "write the second file");
    const a = agents();
    let calls = 0;
    a.implementer = { name: "fake", run: async () => (calls++, limitResult()) };
    const work = workQueue(root, { log, agents: a });
    await poll(() => holds() === 1);
    // no reset time: it waits 30 minutes
    await vi.advanceTimersByTimeAsync(29 * MIN);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * MIN);
    await poll(() => holds() === 2);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(31 * MIN);
    expect(await work).toBe(3);
    expect(calls).toBe(3);
    expect(logs).toContain("queue: stopped after three usage-limit pauses in a row; the paused runs are listed in pairloop runs");
    expect(await states()).toEqual(["paused"]);
    // the item that never started stays queued
    expect((await listQueued(root)).map((i) => [i.prompt, i.state])).toEqual([["write the second file", "waiting"]]);
    expect(logs.join("\n")).toMatch(/Queue stopped: 1 run, 1 paused; 1 item still waiting\./);
  });
});
