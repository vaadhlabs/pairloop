import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import { resumeLoop, runLoop, type LoopOptions } from "../../src/loop/orchestrator.js";
import type { LogEntry } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;
const PLAN = `## Goal\nMake the tests pass.\n\n## Files\n- \`score.txt\`\n\n## Steps\n1. Write score.txt\n\n## Acceptance checks\n- \`node check.mjs\`\n\n## Difficulty\nhard\n`;
const must = { id: "R1.1", severity: "must_fix", title: "still failing", where: "score.txt:1", problem: "p", why: "w", fix: "f" };
const review = (verdict: string, findings: unknown[] = []): FakeStep => ({ output: JSON.stringify({ verdict, summary: `reviewer said ${verdict}`, findings }) });
const score = (passed: number, failed: number): FakeStep => ({ write: { "score.txt": `${passed} ${failed}\n` } });

/** A scripted agent under its own name, counting its calls. */
function named(name: string, script: FakeStep[]): Agent & { calls: number } {
  const fake = new FakeAgent(script);
  const agent = { name, calls: 0, run: (t: AgentTask) => (agent.calls++, fake.run(t)) };
  return agent;
}

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];
const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout.trim();

async function config(escalation: string): Promise<void> {
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: codex }",
      "  reviewer: { agent: claude-code }",
      `  escalation: ${escalation}`,
      "tests: { command: \"node check.mjs\", timeout_s: 30, baseline: false }",
      'verify: { allow: ["node check.mjs"] }',
      "",
    ].join("\n"),
  );
}

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  await writeFile(join(root, "check.mjs"), CHECK);
  await git("add", "-A");
  await git("commit", "-q", "-m", "check");
  logs = [];
});
afterEach(async () => {
  await repo.cleanup();
});

const opts = (reviewer: FakeStep[], escalations: Agent[], planner: FakeStep[] = [{ output: PLAN }]): LoopOptions => ({
  agents: { planner: new FakeAgent(planner), implementer: new FakeAgent([]), reviewer: new FakeAgent(reviewer) },
  escalations,
  log: (m) => logs.push(m),
});

async function entries(runId: string): Promise<LogEntry[]> {
  const text = await readFile(join(root, ".pairloop", "runs", runId, "log.jsonl"), "utf8");
  return text.trim().split("\n").map((l) => JSON.parse(l) as LogEntry);
}

describe("escalation ladder", () => {
  it("one escalation entry behaves as today, written as one role or as a list of one", async () => {
    for (const written of ["{ agent: codex }", "[{ agent: codex }]"]) {
      await config(written);
      const only = named("codex", [score(1, 1)]);
      const r = await runLoop(root, "make the tests pass", opts([review("fix", [must])], [only]));
      expect(r.exitCode).toBe(3);
      expect(r.status.reason).toBe("escalated, and the final review still says fix: reviewer said fix");
      expect(r.status.escalation_index).toBe(0);
      expect(r.status.rounds?.map((x) => x.label)).toEqual(["escalate"]);
      expect(only.calls).toBe(1);
      expect(logs.some((l) => l.includes("trying the next escalation agent"))).toBe(false);
      await git("checkout", "--", ".");
      await git("clean", "-fdq", "-e", ".pairloop");
    }
  });

  it("a rejected final review climbs to the next entry, then stops when the list ends", async () => {
    await config("[{ agent: claude-code }, { agent: codex }]");
    const first = named("claude-code", [score(1, 1)]);
    const second = named("codex", [score(2, 1)]);
    const r = await runLoop(root, "make the tests pass", opts([review("fix", [must]), review("escalate")], [first, second]));
    expect(first.calls).toBe(1);
    expect(second.calls).toBe(1);
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", escalation_index: 1, verdicts: ["fix", "escalate"] });
    expect(r.status.reason).toBe("escalated 2 times, and the last final review still says escalate: reviewer said escalate");
    expect(r.status.rounds?.map((x) => x.label)).toEqual(["escalate", "escalate-2"]);
    expect(Object.keys(r.status.snapshots)).toEqual(expect.arrayContaining(["escalate", "escalate-2"]));
    expect(logs).toContain("[escalate] trying the next escalation agent: codex");
    expect(logs).toContain(`Escalations: escalate by claude-code, escalate-2 by codex; pairloop restore ${r.runId} <round> brings one back.`);
    const es = (await entries(r.runId)).filter((e) => e.role === "escalation");
    expect(es.map((e) => e.agent)).toEqual(["claude-code", "codex"]);
    // the second entry is given the first one's final review
    const prompt = await readFile(join(root, ".pairloop", "runs", r.runId, "escalate-2-prompt.md"), "utf8");
    expect(prompt).toContain("still failing");
    expect(await readFile(join(root, ".pairloop", "runs", r.runId, "escalate-prompt.md"), "utf8")).not.toContain("still failing");
  });

  it("the next entry's accepted final review ends the run accepted", async () => {
    await config("[{ agent: claude-code }, { agent: codex }, { agent: aider }]");
    const third = named("aider", []);
    const r = await runLoop(root, "make the tests pass", opts([review("fix", [must]), review("accept")], [named("claude-code", [score(1, 1)]), named("codex", [score(3, 0)]), third]));
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", escalation_index: 1 });
    expect(third.calls).toBe(0);
  });

  it("resume mid-ladder continues with the current entry", async () => {
    await config("[{ agent: claude-code }, { agent: codex }]");
    // the second entry fails to run, so the run ends in error on it
    const r = await runLoop(root, "make the tests pass", opts([review("fix", [must])], [named("claude-code", [score(1, 1)]), named("codex", [{ exitCode: 2, stderr: "boom" }])]));
    expect(r.status).toMatchObject({ state: "error", step: "escalate", escalation_index: 1 });

    const first = named("claude-code", [score(3, 0)]);
    const second = named("codex", [score(3, 0)]);
    logs = [];
    const again = await resumeLoop(root, r.runId, opts([review("accept")], [first, second], []));
    expect(again.exitCode).toBe(0);
    expect(first.calls).toBe(0);
    expect(second.calls).toBe(1);
    expect(logs).toContain("[escalate] codex");
    expect(again.status.escalation_index).toBe(1);
  });
});

describe("same tests failing", () => {
  // check.mjs that also prints a vitest-style FAIL line for each name in fail.txt
  const NAMED = `import { readFileSync } from "node:fs";
let p = 0, f = 1, names = [];
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
try { names = readFileSync("fail.txt", "utf8").split("\\n").filter(Boolean); } catch {}
for (const n of names) console.log(\` FAIL  \${n}\`);
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;
  const checked = (id: string, title: string, where: string) => ({ ...must, id, title, where, check: "node check.mjs" });
  // a build and a fix that both leave a > b failing, with different findings and a changed diff each time
  const failing = (extra: string): FakeStep => ({ write: { "score.txt": "1 1\n", "fail.txt": "a > b\n", [extra]: "x\n" } });
  const reviews = [review("fix", [checked("R1.1", "first thing", "one.txt:1")]), review("fix", [checked("R2.1", "second thing", "two.txt:2")])];

  beforeEach(async () => {
    await writeFile(join(root, "check.mjs"), NAMED);
    await git("add", "-A");
    await git("commit", "-q", "-m", "named check");
  });

  it("two real rounds failing the same tests escalate, judged from the results kept in status.json", async () => {
    await config("{ agent: codex }");
    const implementer = named("codex", [failing("one.txt"), failing("two.txt")]);
    const r = await runLoop(root, "make the tests pass", {
      agents: { planner: new FakeAgent([{ output: PLAN.replace("hard", "easy") }]), implementer, reviewer: new FakeAgent([...reviews, review("accept")]) },
      escalations: [named("aider", [{ write: { "score.txt": "3 0\n", "fail.txt": "" } }])],
      log: (m) => logs.push(m),
    });
    expect(implementer.calls).toBe(2);
    expect(logs).toContain("[escalate] stuck: same tests failing");
    expect(r.status).toMatchObject({ state: "accepted", escalation_index: 0 });
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "status.json"), "utf8")) as { rounds: Array<{ label: string; tests: { failing?: string[] } }> };
    expect(saved.rounds.slice(0, 2).map((x) => [x.label, x.tests.failing])).toEqual([["build", ["a > b"]], ["fix-1", ["a > b"]]]);
  });

  it("with escalation none, the same tests failing is logged and the fix rounds carry on", async () => {
    await config("none");
    const implementer = named("codex", [failing("one.txt"), failing("two.txt"), { write: { "score.txt": "3 0\n", "fail.txt": "" } }]);
    const r = await runLoop(root, "make the tests pass", {
      agents: { planner: new FakeAgent([{ output: PLAN.replace("hard", "easy") }]), implementer, reviewer: new FakeAgent([...reviews, review("accept")]), escalation: null },
      log: (m) => logs.push(m),
    });
    expect(logs).toContain("[test] the same tests failed again: a > b");
    expect(implementer.calls).toBe(3);
    expect(r.status.state).toBe("accepted");
  });
});

