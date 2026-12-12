import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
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
      `  implementer: ${role("codex")}`,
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
    const { addDaySpend } = await import("../../src/cost/limits.js");
    await addDaySpend(join(root, ".pairloop"), 2.5);
    const r = await start();
    expect(r.exitCode).toBe(3);
    expect(logs.join("\n")).toContain("spend cap reached: $2.50 of the $2.00 day cap; raise limits.day_usd to continue");
  });

  it("login calls never count toward a cap", async () => {
    await config("{ run_usd: 0.5 }");
    const text = (await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).replaceAll(", auth: api_key, api_key_env: PAIRLOOP_LIMITS_KEY", "");
    await writeFile(join(root, ".pairloop", "config.yaml"), text);
    const r = await start();
    expect(r.exitCode).toBe(0);
  });
});
