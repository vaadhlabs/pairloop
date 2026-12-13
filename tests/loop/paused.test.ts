import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentResult } from "../../src/agents/types.js";
import { runsText } from "../../src/commands/runs.js";
import { resumeLoop, runLoop } from "../../src/loop/orchestrator.js";
import { readStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

const PLAN = "## Goal\nWrite a file.\n\n## Files\n- `out.txt`\n\n## Steps\n1. Write out.txt\n\n## Acceptance checks\n- `node -v`\n\n## Difficulty\neasy\n";
const accept: FakeStep = { output: JSON.stringify({ verdict: "accept", summary: "ok", findings: [] }) };
const RESETS = "2026-12-12T16:00:00.000Z";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: claude-code }",
      "  reviewer: { agent: cursor-agent }",
      "  escalation: none",
      "loop: { max_fix_rounds: 1, difficulty_gate: false, verify_findings: false }",
      'tests: { command: "node -e \\"process.exit(0)\\"", timeout_s: 30, baseline: false }',
      "",
    ].join("\n"),
  );
  await execa("git", ["add", "-A"], { cwd: root });
  await execa("git", ["commit", "-q", "-m", "config"], { cwd: root });
  logs = [];
});
afterEach(async () => {
  await repo.cleanup();
});

/** An agent whose every call fails at the plan's usage limit, as a tool's preset reports it. */
function limited(name: string, resetsAt?: string): Agent & { calls: number } {
  const agent = {
    name,
    calls: 0,
    async run(): Promise<AgentResult> {
      agent.calls++;
      return {
        ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "", durationMs: 1,
        error: "Claude AI usage limit reached",
        limit: { message: "Claude AI usage limit reached", ...(resetsAt ? { resetsAt } : {}) },
      };
    },
  };
  return agent;
}

const named = (name: string, steps: FakeStep[]): Agent => {
  const fake = new FakeAgent(steps);
  return { name, run: (t) => fake.run(t) };
};

describe("a plan's usage limit", () => {
  it("a run that hits the limit ends paused and resume carries on", async () => {
    const implementer = limited("claude-code", RESETS);
    const r = await runLoop(root, "write out.txt", {
      agents: { planner: named("claude-code", [{ output: PLAN }]), implementer, reviewer: named("cursor-agent", []), escalation: null },
      log: (m) => logs.push(m),
    });
    expect(r.exitCode).toBe(3);
    expect(implementer.calls).toBe(1);
    const dir = join(root, ".pairloop", "runs", r.runId);
    const status = await readStatus(dir);
    expect(status).toMatchObject({
      state: "paused",
      step: "build",
      reason: "claude-code says its usage limit was reached",
      paused: { role: "implementer", message: "Claude AI usage limit reached", resetsAt: RESETS },
    });
    const at = new Date(RESETS).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    expect(logs.at(-1)).toBe(`Paused: claude-code says its usage limit was reached. Run pairloop resume ${r.runId} after ${at}`);
    expect(logs).toContain("[build] claude-code: Claude AI usage limit reached");
    expect(logs.join("\n")).not.toContain("Error during");
    expect((await runsText(join(root, ".pairloop")))[0]).toMatch(new RegExp(`^${r.runId}  paused `));

    const again = await resumeLoop(root, r.runId, {
      agents: { planner: named("claude-code", []), implementer: named("claude-code", [{ write: { "out.txt": "hello\n" } }]), reviewer: named("cursor-agent", [accept]), escalation: null },
      log: (m) => logs.push(m),
    });
    expect(again.exitCode).toBe(0);
    const done = await readStatus(dir);
    expect(done.state).toBe("accepted");
    expect(done.paused).toBeUndefined();
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("hello\n");
  });

  it("a limit with no reset time says to resume later, and a read-only role pauses the same way", async () => {
    const r = await runLoop(root, "write out.txt", {
      agents: { planner: limited("claude-code"), implementer: named("claude-code", []), reviewer: named("cursor-agent", []), escalation: null },
      log: (m) => logs.push(m),
    });
    expect(r.exitCode).toBe(3);
    const status = await readStatus(join(root, ".pairloop", "runs", r.runId));
    expect(status).toMatchObject({ state: "paused", step: "plan", paused: { role: "planner", message: "Claude AI usage limit reached" } });
    expect(status.paused?.resetsAt).toBeUndefined();
    expect(logs.at(-1)).toBe(`Paused: claude-code says its usage limit was reached. Run pairloop resume ${r.runId} later`);
  });

  it("a paused run keeps its sessions", async () => {
    const text = (await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).replace("version: 1", "version: 1\nsessions: chain");
    await writeFile(join(root, ".pairloop", "config.yaml"), text);
    const planner = new FakeAgent([{ output: PLAN }], { sessions: true });
    const implementer = Object.assign(limited("claude-code", RESETS), { sessions: { newId: async () => "impl-1" } });
    const r = await runLoop(root, "write out.txt", {
      agents: { planner, implementer, reviewer: named("cursor-agent", []), escalation: null },
      log: (m) => logs.push(m),
    });
    const status = await readStatus(join(root, ".pairloop", "runs", r.runId));
    expect(status.state).toBe("paused");
    expect(status.sessions?.planner).toBe("fake-1");
  });
});
