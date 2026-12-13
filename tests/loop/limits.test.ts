import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import { CommandAgent } from "../../src/agents/command.js";
import { PRESETS } from "../../src/agents/presets.js";
import { addDaySpend } from "../../src/cost/limits.js";
import { resumeLoop, runLoop, RunRefused } from "../../src/loop/orchestrator.js";
import { makeRepo } from "../helpers/repo.js";

const PLAN = "## Goal\nMake the tests pass.\n\n## Files\n- `score.txt`\n\n## Steps\n1. Write score.txt\n\n## Acceptance checks\n- `node check.mjs`\n\n## Difficulty\neasy\n";
const accept: FakeStep = { output: JSON.stringify({ verdict: "accept", summary: "ok", findings: [] }), costUsd: 0.6 };

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];

async function config(limits: string): Promise<void> {
  const role = (a: string) => `{ agent: ${a}, auth: api_key, api_key_env: PAIRLOOP_LIMITS_KEY }`;
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      `  planner: ${role("claude-code")}`,
      `  implementer: ${role("cursor-agent")}`,
      `  reviewer: ${role("claude-code")}`,
      "  escalation: none",
      "loop: { max_fix_rounds: 1, difficulty_gate: false, verify_findings: true }",
      'tests: { command: "node check.mjs", timeout_s: 30, baseline: false }',
      `limits: ${limits}`,
      "",
    ].join("\n"),
  );
}

beforeEach(async () => {
  process.env.PAIRLOOP_LIMITS_KEY = "sk-test";
  repo = await makeRepo();
  root = repo.root;
  await writeFile(join(root, "check.mjs"), "process.exit(0)\n");
  await execa("git", ["add", "-A"], { cwd: root });
  await execa("git", ["commit", "-q", "-m", "check"], { cwd: root });
  logs = [];
});
afterEach(async () => {
  delete process.env.PAIRLOOP_LIMITS_KEY;
  await repo.cleanup();
});

const agentsFor = (n: { planner?: FakeStep[]; implementer?: FakeStep[]; reviewer?: FakeStep[] }) => ({
  planner: new FakeAgent(n.planner ?? []),
  implementer: new FakeAgent(n.implementer ?? []),
  reviewer: new FakeAgent(n.reviewer ?? []),
  escalation: null,
});
const start = () =>
  runLoop(root, "make the tests pass", {
    agents: agentsFor({ planner: [{ output: PLAN, costUsd: 0.6 }], implementer: [{ write: { "score.txt": "1 0\n" }, costUsd: 0.6 }], reviewer: [accept] }),
    log: (m) => logs.push(m),
  });

describe("spend caps in a run", () => {
  it("a run stops before the call that would pass the run cap", async () => {
    await config("{ run_usd: 1 }");
    const r = await start();
    expect(r.exitCode).toBe(3);
    const line = "spend cap reached: $1.20 of the $1.00 run cap; raise limits.run_usd to continue";
    expect(logs.join("\n")).toContain(line);
    const status = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "status.json"), "utf8"));
    expect(status).toMatchObject({ state: "stopped", reason: line });
    const log = (await readFile(join(root, ".pairloop", "runs", r.runId, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.map((e) => e.role).filter((r) => r !== "tests")).toEqual(["planner", "implementer"]);
    // the day's ledger has both calls
    const file = (await readdir(join(root, ".pairloop", "spend"))).find((f) => f.endsWith(".json"))!;
    expect(JSON.parse(await readFile(join(root, ".pairloop", "spend", file), "utf8")).cash_usd).toBeCloseTo(1.2);
  });

  it("resume refuses while the run is still over its cap, and goes on once the cap is raised", async () => {
    await config("{ run_usd: 1 }");
    const r = await start();
    const again = resumeLoop(root, r.runId, { agents: agentsFor({ reviewer: [accept] }), log: (m) => logs.push(m) });
    await expect(again).rejects.toThrow(RunRefused);
    await expect(resumeLoop(root, r.runId, { agents: agentsFor({ reviewer: [accept] }) })).rejects.toThrow(
      "spend cap reached: $1.20 of the $1.00 run cap; raise limits.run_usd to continue",
    );
    await config("{ run_usd: 5 }");
    const ok = await resumeLoop(root, r.runId, { agents: agentsFor({ reviewer: [accept] }), log: (m) => logs.push(m) });
    expect(ok.exitCode).toBe(0);
  });

  it("the day cap stops a run too, counting what other runs spent today", async () => {
    await config("{ day_usd: 2 }");
    await addDaySpend(join(root, ".pairloop"), 1.5);
    const r = await start();
    expect(r.exitCode).toBe(3);
    expect(logs.join("\n")).toContain("spend cap reached: $2.10 of the $2.00 day cap; raise limits.day_usd to continue");
  });

  it("a new run is refused before it starts when today's spend has reached the day cap", async () => {
    await config("{ day_usd: 2 }");
    await addDaySpend(join(root, ".pairloop"), 2.5);
    let called = 0;
    const counting = { name: "fake", run: async () => (called++, { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 }) };
    const r = runLoop(root, "make the tests pass", { agents: { planner: counting, implementer: counting, reviewer: counting, escalation: null }, log: (m) => logs.push(m) });
    await expect(r).rejects.toBeInstanceOf(RunRefused);
    await expect(r).rejects.toMatchObject({ why: "cap", message: "spend cap reached: $2.50 of the $2.00 day cap; raise limits.day_usd to continue" });
    expect(called).toBe(0);
    // nothing was started: no run folder, no lock
    expect(await readdir(join(root, ".pairloop", "runs")).catch(() => [])).toEqual([]);
  });

  it("claude stopping a call at --max-budget-usd stops the run at the cap, and the call's cost still counts", async () => {
    await config("{ run_usd: 0.7 }");
    const cfg = join(root, ".pairloop", "config.yaml");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace(/implementer: \{ agent: cursor-agent/, "implementer: { agent: claude-code"));
    // the reply claude 2.1.148 gave on a real machine at --max-budget-usd 0.0001, with exit 1
    const reply = { type: "result", subtype: "error_max_budget_usd", is_error: true, result: null, duration_ms: 2875, num_turns: 1, session_id: "0b1c", total_cost_usd: 0.1347, usage: { input_tokens: 3, cache_creation_input_tokens: 35921, cache_read_input_tokens: 0, output_tokens: 1 } };
    await writeFile(join(root, "..", `claude-${process.pid}.mjs`), `process.stdout.write(${JSON.stringify(JSON.stringify(reply))}); process.exit(1);`);
    const rc = { agent: "claude-code", auth: "api_key" as const, api_key_env: "PAIRLOOP_LIMITS_KEY", timeout_s: 60 };
    const claude = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc, [process.execPath, join(root, "..", `claude-${process.pid}.mjs`)]);
    const r = await runLoop(root, "make the tests pass", {
      agents: { planner: new FakeAgent([{ output: PLAN, costUsd: 0.6 }]), implementer: claude, reviewer: new FakeAgent([accept]), escalation: null },
      log: (m) => logs.push(m),
    });
    await rm(join(root, "..", `claude-${process.pid}.mjs`), { force: true });
    expect(r.exitCode).toBe(3);
    const line = "spend cap reached: $0.73 of the $0.70 run cap; raise limits.run_usd to continue";
    const status = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "status.json"), "utf8"));
    expect(status).toMatchObject({ state: "stopped", step: "build", reason: line });
    const log = (await readFile(join(root, ".pairloop", "runs", r.runId, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.find((e) => e.role === "implementer")).toMatchObject({ exit: 1, cost_usd: 0.1347, cash_usd: 0.1347, priced: "tool" });
  });

  it("under a cap, a cash call that can't be priced is said once per role", async () => {
    await config("{ run_usd: 5 }");
    const cfg = join(root, ".pairloop", "config.yaml");
    // the finding goes straight to a fix round, so the implementer is called twice
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("verify_findings: true", "verify_findings: false"));
    // cursor-agent reports tokens but no cost, and this config gives it no model to price them at
    const usage = { input: 1000, cacheWrite: null, cacheRead: null, output: 100 };
    const r = await runLoop(root, "make the tests pass", {
      agents: agentsFor({
        planner: [{ output: PLAN, costUsd: 0.1 }],
        implementer: [{ write: { "score.txt": "1 0\n" }, usage }, { write: { "score.txt": "2 0\n" }, usage }],
        reviewer: [{ output: JSON.stringify({ verdict: "fix", summary: "again", findings: [{ id: "F1", severity: "must_fix", title: "t", where: "score.txt", problem: "p", why: "w", fix: "f" }] }), costUsd: 0.1 }, accept],
      }),
      log: (m) => logs.push(m),
    });
    expect(r.exitCode).toBe(0);
    const line = "warning: implementer (cursor-agent) can't be priced, so its calls don't count toward limits; set its model and add that under prices:";
    expect(logs.filter((l) => l === line)).toHaveLength(1);
    const log = (await readFile(join(root, ".pairloop", "runs", r.runId, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(log.filter((e) => e.role === "implementer").map((e) => e.priced)).toEqual(["unpriced", "unpriced"]);
  });

  it("login calls never count toward a cap", async () => {
    await config("{ run_usd: 0.5 }");
    const text = (await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).replaceAll(", auth: api_key, api_key_env: PAIRLOOP_LIMITS_KEY", "");
    await writeFile(join(root, ".pairloop", "config.yaml"), text);
    const r = await start();
    expect(r.exitCode).toBe(0);
  });
});
