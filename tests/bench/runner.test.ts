import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { AgentTask } from "../../src/agents/types.js";
import { runOne } from "../../src/bench/runner.js";
import type { BenchTask } from "../../src/bench/tasks.js";
import { makeRepo } from "../helpers/repo.js";

const PLAN = "## Goal\nWrite it.\n\n## Files\n- `out.txt`\n\n## Steps\n1. Write out.txt\n\n## Acceptance checks\n- `true`\n\n## Difficulty\neasy\n";
const review = (verdict: string): FakeStep => ({ output: JSON.stringify({ verdict, summary: "s", findings: [] }) });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let benchDir: string;
let cfg: string;
const git = async (...a: string[]) => (await execa("git", a, { cwd: root })).stdout;
const snap = async () => [
  await git("status", "--porcelain"), await git("rev-parse", "HEAD"),
  await git("for-each-ref", "refs/heads", "refs/tags"), await git("diff", "--cached"),
];
const agents = (impl: FakeStep[], verdict = "accept") => ({
  planner: new FakeAgent([{ output: PLAN }]),
  implementer: new FakeAgent(impl),
  reviewer: new FakeAgent([review(verdict)]),
  escalation: null,
});
const task = (check: string, extra: Partial<BenchTask> = {}): BenchTask => ({ name: "t1", dir: root, prompt: "write out.txt", check, timeout_s: 30, ...extra });

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  benchDir = join(root, ".pairloop", "bench", "b1");
  cfg = join(root, "cfg-a.yaml");
  await writeFile(cfg, [
    "version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }",
    "  reviewer: { agent: claude-code }", "  escalation: none",
    "loop: { max_fix_rounds: 1, difficulty_gate: true, verify_findings: false }", "",
  ].join("\n"));
  await git("add", "-A");
  await git("commit", "-q", "-m", "cfg");
});
const cleanupsAfter: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanupsAfter.splice(0)) await c();
  await repo.cleanup();
});

/** An implementer that, like a run with helper mode, leaves helper entries in the run's log. */
class HelperLoggingAgent extends FakeAgent {
  override async run(task: AgentTask) {
    const line = (o: object) => JSON.stringify(o) + "\n";
    await appendFile(join(task.runDir, "log.jsonl"), line({ role: "helper", agent: "m", step: "build", exit: 0, note: "read_file" }) + line({ role: "helper", agent: "m", step: "build", exit: 1, note: "ask" }));
    return super.run(task);
  }
}

/** An implementer that leaves one escalation entry in the run's log, as an escalated call would. */
class EscalationLoggingAgent extends FakeAgent {
  override async run(task: AgentTask) {
    await appendFile(join(task.runDir, "log.jsonl"), JSON.stringify({ role: "escalation", agent: "claude-code", step: "build", exit: 0 }) + "\n");
    return super.run(task);
  }
}

/** Logs helper entries, then breaks the run folder so the loop can no longer record its own failure and runLoop itself rejects. */
class ThrowingAgent extends FakeAgent {
  override async run(task: AgentTask): Promise<never> {
    await appendFile(join(task.runDir, "log.jsonl"), JSON.stringify({ role: "helper", agent: "m", step: "build", exit: 0, cost_usd: 0.25 }) + "\n");
    await rm(join(task.runDir, "status.json"), { force: true });
    await mkdir(join(task.runDir, "status.json"));
    await writeFile(join(task.runDir, "status.json", "x"), "x");
    throw new Error("planner died");
  }
}

describe("bench runner", () => {
  it("runner: helper calls and cost are read from the log when the loop throws", async () => {
    const r = await runOne(root, benchDir, cfg, task("true"), 1, {
      agents: { ...agents([]), planner: new ThrowingAgent([]), implementer: new FakeAgent([]) },
    });
    expect(r.error).toBeDefined();
    expect(r.helperCalls).toBe(1);
    expect(r.listUsd).toBeCloseTo(0.25);
  });

  it("runner: helper entries in the run's log are counted", async () => {
    const r = await runOne(root, benchDir, cfg, task("test -f out.txt"), 1, {
      agents: { ...agents([]), implementer: new HelperLoggingAgent([{ write: { "out.txt": "hi" } }]) },
    });
    expect(r.helperCalls).toBe(2);
    const none = await runOne(root, benchDir, cfg, task("test -f out.txt"), 2, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(none.helperCalls).toBe(0);
  });

  it("runner: escalation entries in the run's log are counted", async () => {
    const r = await runOne(root, benchDir, cfg, task("test -f out.txt"), 1, {
      agents: { ...agents([]), implementer: new EscalationLoggingAgent([{ write: { "out.txt": "hi" } }]) },
    });
    expect(r.escalations).toBe(1);
    const none = await runOne(root, benchDir, cfg, task("test -f out.txt"), 2, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(none.escalations).toBe(0);
  });

  it("runner: a run folder that was already in HEAD is not mistaken for the loop's when it throws early", async () => {
    const old = join(root, ".pairloop", "runs", "old-run");
    await mkdir(old, { recursive: true });
    await writeFile(join(old, "log.jsonl"), JSON.stringify({ role: "helper", cost_usd: 9 }) + "\n");
    await git("add", "-f", ".pairloop/runs/old-run/log.jsonl");
    await writeFile(cfg, "version: [unclosed\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "seed");
    const r = await runOne(root, benchDir, cfg, task("true"), 1, { agents: agents([]) });
    expect(r.error).toBeDefined();
    expect(r.helperCalls).toBe(0);
    expect(r.listUsd).toBeNull();
  });

  it("runner: check runs inside the worktree, not the user's tree", async () => {
    const r = await runOne(root, benchDir, cfg, task("pwd > where.txt && cat where.txt && test -f out.txt"), 1, {
      agents: agents([{ write: { "out.txt": "hi" } }]),
    });
    expect(r).toMatchObject({ config: "cfg-a", task: "t1", repeat: 1, exitCode: 0, passed: true, rounds: 1 });
    expect(r.error).toBeUndefined();
    expect(existsSync(join(root, "where.txt"))).toBe(false);
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    expect(existsSync(join(benchDir, "wt-1"))).toBe(false);
    // the run folder survives the worktree
    expect(existsSync(join(benchDir, "runs", "cfg-a", "t1", "1", "status.json"))).toBe(true);
    expect(r.runId).not.toBe("");
  });

  it("runner: the check's cwd is under the bench worktree path", async () => {
    const r = await runOne(root, benchDir, cfg, task("pwd > $PWD/../cwd.txt; test -f out.txt"), 1, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(r.passed).toBe(true);
    const where = (await readFile(join(benchDir, "cwd.txt"), "utf8")).trim();
    expect(where).toMatch(/\.pairloop[\\/]bench[\\/]b1[\\/]wt-\d+$/);
  });

  it("runner: user tree, index and HEAD unchanged after a bench run", async () => {
    await mkdir(join(root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, ".pairloop", "rules", "x.md"), "rule");
    const before = await snap();
    await runOne(root, benchDir, cfg, task("test -f out.txt"), 1, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(await snap()).toEqual(before);
    expect(await git("worktree", "list")).not.toContain("wt-");
  });

  it("runner: passed reflects the check exit code, not the loop's verdict", async () => {
    const accepted = await runOne(root, benchDir, cfg, task("test -f never.txt"), 1, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(accepted).toMatchObject({ exitCode: 0, passed: false });
    const stopped = await runOne(root, benchDir, cfg, task("test -f out.txt"), 2, {
      agents: { planner: new FakeAgent([{ output: PLAN }]), implementer: new FakeAgent([{ write: { "out.txt": "hi" } }]), reviewer: new FakeAgent([{ exitCode: 1 }, { exitCode: 1 }, { exitCode: 1 }]), escalation: null },
    });
    expect(stopped.exitCode).not.toBe(0);
    expect(stopped.passed).toBe(true);
  });

  it("runner: a timed-out check does not pass", async () => {
    const r = await runOne(root, benchDir, cfg, task("sleep 5", { timeout_s: 0.3 }), 1, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(r.passed).toBe(false);
    expect(r.error).toMatch(/timed out/);
  });

  it("runner: run folders do not collide and odd names are refused", async () => {
    const mk = async (name: string) => { const f = join(root, `${name}.yaml`); await writeFile(f, await readFile(cfg, "utf8")); return f; };
    const a = await runOne(root, benchDir, await mk("a"), task("true", { name: "b-c" }), 1, { agents: agents([{ write: { "out.txt": "1" } }]) });
    const b = await runOne(root, benchDir, await mk("a-b"), task("true", { name: "c" }), 1, { agents: agents([{ write: { "out.txt": "1" } }]) });
    expect(existsSync(join(benchDir, "runs", "a", "b-c", "1", "status.json"))).toBe(true);
    expect(existsSync(join(benchDir, "runs", "a-b", "c", "1", "status.json"))).toBe(true);
    expect(a.runId).not.toBe(b.runId);
    for (const name of ["x/y", "x\\y", ".."]) {
      await expect(runOne(root, benchDir, cfg, task("true", { name }), 1, {})).rejects.toThrow(/may not contain/);
    }
  });

  it("runner: the run's diff is saved under the bench folder, and the hidden files are left out of it", async () => {
    const c1 = await git("rev-parse", "HEAD");
    await mkdir(join(root, "test"), { recursive: true });
    await writeFile(join(root, "test", "a.test.js"), "SECRET_HIDDEN_TEST");
    await git("add", "-A");
    await git("commit", "-q", "-m", "tests");
    const c2 = await git("rev-parse", "HEAD");
    const hidden = task("test -f out.txt && test -f test/a.test.js", { base: c1, hidden: { from: c2, paths: ["test/a.test.js"] } });
    const r = await runOne(root, benchDir, cfg, hidden, 1, { agents: agents([{ write: { "out.txt": "hi" } }]) });
    expect(r.passed).toBe(true);
    expect(r.diffFile).toBe(join(benchDir, "diffs", "cfg-a", "t1", "1.diff"));
    const diff = await readFile(r.diffFile!, "utf8");
    expect(diff).toContain("out.txt");
    expect(diff).not.toContain("a.test.js");
    expect(diff).not.toContain("SECRET_HIDDEN_TEST");
    expect(diff).not.toContain(".pairloop");
  });

  it("runner: a worktree task's diff is taken against its starting commit", async () => {
    const r = await runOne(root, benchDir, cfg, task("test -f out.txt"), 1, { agents: agents([{ write: { "out.txt": "hello" } }]) });
    const diff = await readFile(r.diffFile!, "utf8");
    expect(diff).toContain("+++ b/out.txt");
    expect(diff).toContain("+hello");
  });
});

describe("bench runs under spend caps and usage limits", () => {
  const KEY = "PAIRLOOP_BENCH_CAP_KEY";
  let capped: string;
  beforeEach(async () => {
    process.env[KEY] = "sk-test";
    const role = (a: string) => `{ agent: ${a}, auth: api_key, api_key_env: ${KEY} }`;
    capped = join(root, "cfg-capped.yaml");
    await writeFile(capped, [
      "version: 1", "roles:", `  planner: ${role("claude-code")}`, `  implementer: ${role("cursor-agent")}`,
      `  reviewer: ${role("claude-code")}`, "  escalation: none",
      "loop: { max_fix_rounds: 1, difficulty_gate: false, verify_findings: false }",
      "limits: { day_usd: 1.2 }", "",
    ].join("\n"));
  });
  afterEach(() => {
    delete process.env[KEY];
  });
  const paid = () => ({
    planner: new FakeAgent([{ output: PLAN, costUsd: 0.6 }]),
    implementer: new FakeAgent([{ write: { "out.txt": "hi" }, costUsd: 0.5 }]),
    reviewer: new FakeAgent([{ ...review("accept"), costUsd: 0.2 }]),
    escalation: null,
  });

  it("runner: every bench run counts against the project's day ledger, so the run after the cap is refused and marked blocked", async () => {
    const first = await runOne(root, benchDir, capped, task("test -f out.txt"), 1, { agents: paid() });
    expect(first).toMatchObject({ exitCode: 0, passed: true, cashUsd: 1.3 });
    expect(first.blocked).toBeUndefined();
    // the ledger is the project's, not the throwaway tree's
    const day = (await readFile(join(root, ".pairloop", "spend", (await readdir(join(root, ".pairloop", "spend"))).find((f) => f.endsWith(".json"))!), "utf8"));
    expect(JSON.parse(day).cash_usd).toBeCloseTo(1.3);
    const second = await runOne(root, benchDir, capped, task("test -f out.txt"), 2, { agents: paid() });
    const line = "spend cap reached: $1.30 of the $1.20 day cap; raise limits.day_usd to continue";
    expect(second).toMatchObject({ passed: false, blocked: line, error: `blocked: ${line}` });
    // a solo arm counts against the same ledger
    const solo = await runOne(root, benchDir, capped, task("test -f out.txt"), 3, { agents: paid(), mode: "solo" });
    expect(solo).toMatchObject({ passed: false, blocked: line });
  });

  it("runner: a run a usage limit paused is blocked, and its check isn't run", async () => {
    const marker = join(root, "..", `checked-${Date.now()}`);
    cleanupsAfter.push(() => rm(marker, { force: true }));
    const limited = {
      name: "fake",
      run: async () => ({ ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "", durationMs: 1, error: "usage limit reached", limit: { message: "usage limit reached" } }),
    };
    const r = await runOne(root, benchDir, cfg, task(`node -e "require('fs').writeFileSync(process.argv[1], 'x')" ${JSON.stringify(marker)}`), 1, {
      agents: { ...agents([]), implementer: limited },
    });
    expect(r).toMatchObject({ exitCode: 3, passed: false, blocked: "usage limit: usage limit reached", error: "blocked: usage limit: usage limit reached" });
    expect(existsSync(marker)).toBe(false);
  });

  it("runner: a run stopped mid-way at a spend cap is blocked", async () => {
    await writeFile(capped, (await readFile(capped, "utf8")).replace("day_usd: 1.2", "run_usd: 1"));
    const r = await runOne(root, benchDir, capped, task("true"), 1, { agents: paid() });
    expect(r.blocked).toBe("spend cap reached: $1.10 of the $1.00 run cap; raise limits.run_usd to continue");
    expect(r.passed).toBe(false);
  });
});
