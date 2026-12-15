import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import { templateAgent } from "../../src/agents/command.js";
import { EndpointAgent } from "../../src/agents/endpoint.js";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import type { RoleName } from "../../src/config/schema.js";
import { resumeLoop, runLoop, RunRefused } from "../../src/loop/orchestrator.js";
import { assertNoCommit } from "../../src/loop/guard.js";
import { latestRun, type LogEntry } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;

/** check.mjs as a project without its installs: until `fixedBy` exists the test runner isn't there at all. */
const ENV_CHECK = (fixedBy = "score.txt") => `import { existsSync } from "node:fs";
if (!existsSync("${fixedBy}")) { console.log("sh: vitest: command not found"); process.exit(127); }
${CHECK}`;

const PLAN = (difficulty = "easy") =>
  `## Goal\nMake the tests pass.\n\n## Files\n- \`score.txt\`\n\n## Steps\n1. Write score.txt\n\n## Acceptance checks\n- \`node check.mjs\`\n\n## Difficulty\n${difficulty}\n`;

type F = { id: string; severity: "must_fix" | "should_fix"; title: string; where: string; problem: string; why: string; fix: string; check?: string };
const must = (id: string, title: string, where = "score.txt:1"): F => ({
  id, severity: "must_fix", title, where, problem: "p", why: "w", fix: "f", check: "node check.mjs",
});
const review = (verdict: string, findings: F[] = [], extra: Record<string, unknown> = {}): FakeStep => ({
  output: JSON.stringify({ verdict, summary: `reviewer said ${verdict}`, findings, ...extra }),
});
const score = (passed: number, failed: number): FakeStep => ({ write: { "score.txt": `${passed} ${failed}\n` } });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let head: string;
let branches: string;
let logs: string[];
const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout.trim();

async function config(o: { escalation?: boolean; rounds?: number; gate?: boolean; baseline?: boolean } = {}): Promise<void> {
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: codex }",
      "  reviewer: { agent: claude-code }",
      `  escalation: ${o.escalation === false ? "none" : "{ agent: codex }"}`,
      `loop: { max_fix_rounds: ${o.rounds ?? 2}, difficulty_gate: ${o.gate ?? true}, verify_findings: true }`,
      // check.mjs fails until a step writes score.txt, so the check before any change is off unless a test turns it on
      `tests: { command: "node check.mjs", timeout_s: 30, baseline: ${o.baseline ?? false} }`,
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
  head = await git("rev-parse", "HEAD");
  branches = await git("for-each-ref", "refs/heads", "refs/tags");
  logs = [];
  await config();
});

afterEach(async () => {
  // pairloop never commits, moves a branch or stages anything, whatever the scenario
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("for-each-ref", "refs/heads", "refs/tags")).toBe(branches);
  expect(await git("diff", "--cached", "--name-only")).toBe("");
  expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  await repo.cleanup();
});

type Script = Partial<Record<RoleName, FakeStep[] | Agent | null>>;
function agents(s: Script): Record<RoleName, Agent | null> {
  const pick = (r: RoleName): Agent | null => {
    const v = s[r];
    if (v === null) return null;
    if (v === undefined) return new FakeAgent([]);
    return Array.isArray(v) ? new FakeAgent(v) : v;
  };
  return { planner: pick("planner"), implementer: pick("implementer"), reviewer: pick("reviewer"), escalation: pick("escalation") };
}

/** Commits what a test set up before its run; the run itself must still leave HEAD and every branch alone. */
async function commitSetup(): Promise<void> {
  await git("add", "-A");
  await git("commit", "-q", "-m", "setup");
  head = await git("rev-parse", "HEAD");
  branches = await git("for-each-ref", "refs/heads", "refs/tags");
}

/** The tests can't run until a step writes score.txt, the way a project without node_modules fails. */
/** The tests can't run until a step writes `fixedBy` (score.txt by default, so the build's own write installs them). */
async function brokenEnvironment(fixedBy?: string): Promise<void> {
  await writeFile(join(root, "check.mjs"), ENV_CHECK(fixedBy));
  await commitSetup();
}

const run = (s: Script, signal?: AbortSignal) =>
  runLoop(root, "make the tests pass", { agents: agents(s), log: (m) => logs.push(m), ...(signal ? { signal } : {}) });

async function entries(runId: string): Promise<LogEntry[]> {
  const text = await readFile(join(root, ".pairloop", "runs", runId, "log.jsonl"), "utf8");
  return text.trim().split("\n").map((l) => JSON.parse(l) as LogEntry);
}
const count = (es: LogEntry[], role: string) => es.filter((e) => e.role === role).length;

describe("loop", () => {
  it("loop: an accepted in-place run ends by saying how to review and commit; a stopped one says what needs deciding and how to act on it", async () => {
    const ok = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(ok.exitCode).toBe(0);
    expect(logs.at(-1)).toBe("Review the changes with git status and git diff, then commit when you're happy.");
    await git("checkout", "--", ".");
    await git("clean", "-fdq", "-e", ".pairloop");
    logs = [];
    const stopped = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    expect(stopped.exitCode).toBe(3);
    expect(logs.at(-1)).toBe(
      `Needs your decision: the reviewer asks for a human: reviewer said ask_human. Then pairloop resume ${stopped.runId} carries on, or pairloop restore ${stopped.runId} start undoes the run's changes.`,
    );
  });

  it("loop: every agent step reports through the progress reporter and ends with its totals line", async () => {
    // an endpoint-like agent: it reports the tokens it writes through the task
    const counting: Agent = {
      name: "endpoint",
      label: "qwen3.8-27b",
      countsTokens: true,
      async run(task: AgentTask) {
        task.onTokens?.(1234, false);
        return new FakeAgent([score(3, 0)]).run(task);
      },
    };
    const writes: string[] = [];
    const r = await runLoop(root, "make the tests pass", {
      agents: agents({ planner: [{ output: PLAN() }], implementer: counting, reviewer: [review("accept")] }),
      log: (m) => logs.push(m),
      progress: { tty: { write: (s) => writes.push(s) } },
    });
    expect(r.exitCode).toBe(0);
    expect(logs.filter((l) => / done in /.test(l)).map((l) => l.replace(/\d+m\d\ds|\d+\.\ds/, "T"))).toEqual([
      "[plan] done in T",
      "[build] done in T · 1,234 tokens",
      "[review] done in T",
    ]);
    expect(writes).toContain("\r\x1b[2K[build] qwen3.8-27b · 0.0s");
    // the reporter's wrapper keeps the agent's own name in the run's log
    expect((await entries(r.runId)).map((e) => e.agent)).toContain("endpoint");
  });

  it("loop: every step that starts ends with exactly one line; tests say how they ended, checks say what they showed, a re-ask says so", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      // the first answer isn't in the findings format, so the reviewer is asked once more
      reviewer: [review("maybe"), review("fix", [must("R1.1", "one test fails")]), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const dir = join(root, ".pairloop", "runs", r.runId);
    const steps = logs
      .filter((l) => /^\[(plan|build|test|review|fix|verify)\] /.test(l))
      .map((l) => l.replace(/\d+m\d\ds|\d+(\.\d)?s\b/g, "T").replace(dir, "<run>"));
    expect(steps).toEqual([
      "[plan] fake",
      "[plan] done in T",
      "[build] fake",
      "[build] done in T",
      "[test] node check.mjs",
      "[test] failed (exit 1) in T — see <run>/tests-1.txt",
      "[review] fake",
      "[review] done in T",
      '[review] the answer wasn\'t in the findings format (verdict: Invalid option: expected one of "accept"|"fix"|"escalate"|"replan"|"ask_human"); asking once more',
      "[review] re-asked for findings in the right format, done in T",
      "[verify] R1.1: node check.mjs",
      "[verify] R1.1: the check failed (exit 1) in T, so the finding stands",
      "[fix] fake",
      "[fix] done in T",
      "[test] node check.mjs",
      "[test] passed in T",
      "[review] fake",
      "[review] done in T",
    ]);
    // the second reviewer call is named in the run's log too
    expect((await entries(r.runId)).filter((e) => e.role === "reviewer").map((e) => e.note)).toEqual([undefined, "re-asked for findings in the right format", undefined]);
  });

  it("loop: a plan that isn't in the right format is re-asked once, and the lines say so", async () => {
    const r = await run({ planner: [{ output: "no headings at all" }, { output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    const plan = logs.filter((l) => l.startsWith("[plan] ")).map((l) => l.replace(/\d+m\d\ds|\d+\.\ds/, "T"));
    expect(plan[0]).toBe("[plan] fake");
    expect(plan[1]).toBe("[plan] done in T");
    expect(plan[2]).toMatch(/^\[plan\] the plan wasn't in the right format \(.*## Goal.*\); asking once more$/);
    expect(plan[3]).toBe("[plan] re-asked for a plan in the right format, done in T");
    expect(plan).toHaveLength(4);
  });

  it("loop: a check that passes on the current code says the finding is lowered", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(3, 0)],
      reviewer: [review("fix", [must("R1.1", "looks wrong")])],
    });
    expect(r.exitCode).toBe(0);
    expect(logs.find((l) => l.startsWith("[verify] R1.1: the check"))).toMatch(/^\[verify\] R1\.1: the check passed in \d+\.\ds, so the finding is lowered to should-fix$/);
  });

  it("loop: happy path accepts in round 1", async () => {
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", step: "done", round: 1, verdicts: ["accept"] });
    expect(Object.keys(r.status.snapshots).sort()).toEqual(["build", "start"]);
    expect(r.status.rounds?.[0]).toMatchObject({ round: 1, label: "build", tests: { passed: 3, failed: 0 } });
    expect(await readFile(join(root, "score.txt"), "utf8")).toBe("3 0\n");
    const es = await entries(r.runId);
    expect(es.map((e) => e.role)).toEqual(["planner", "implementer", "tests", "reviewer"]);
    expect(existsSync(join(root, ".pairloop", "runs", r.runId, "tests-1.txt"))).toBe(true);
    expect(logs.join("\n")).toMatch(/accepted/);
  });

  it("loop: announces personal rules once at the start, and the planner is given them", async () => {
    const dir = join(process.env.PAIRLOOP_CONFIG_DIR!, "rules");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "shared.md"), "MY HOUSE RULE");
    try {
      const inner = new FakeAgent([{ output: PLAN() }]);
      let system = "";
      const planner: Agent = {
        name: "spy",
        writesOutput: () => false,
        run: (task) => {
          system = task.systemText ?? "";
          return inner.run(task);
        },
      };
      const r = await run({ planner, implementer: [score(3, 0)], reviewer: [review("accept")] });
      expect(r.exitCode).toBe(0);
      expect(logs.filter((l) => l.startsWith("using your rules from"))).toEqual([`using your rules from ${dir}`]);
      expect(system).toBe("MY HOUSE RULE");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loop: a bad personal file warns once per run, not once per step", async () => {
    const dir = join(process.env.PAIRLOOP_CONFIG_DIR!, "rules");
    await mkdir(join(dir, "shared.md"), { recursive: true });
    try {
      const r = await run({
        planner: [{ output: PLAN() }],
        implementer: [score(2, 1), score(3, 0)],
        reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
      });
      expect(r.exitCode).toBe(0);
      expect(logs.filter((l) => l.includes("skipped") && l.includes("shared.md"))).toEqual([`warning: skipped ${join(dir, "shared.md")}: not a file`]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("loop: no personal rules, no announcement", async () => {
    await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(logs.some((l) => l.includes("your rules"))).toBe(false);
  });

  it("loop: fix round then accept", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", round: 2, verdicts: ["fix", "accept"] });
    expect(r.status.snapshots["fix-1"]).toBe(`refs/pairloop/${r.runId}/fix-1`);
    const dir = join(root, ".pairloop", "runs", r.runId);
    expect(await readFile(join(dir, "fix-prompt-1.md"), "utf8")).toContain("one test fails");
    // the second review sees the first round's findings
    expect(await readFile(join(dir, "review-prompt-2.md"), "utf8")).toContain("R1.1");
  });

  it("loop: no must-fix left after verification accepts even when the reviewer said fix", async () => {
    // the check passes on the current code, so the must-fix is demoted
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("fix", [must("R1.1", "looks off")])] });
    expect(r.exitCode).toBe(0);
    expect(r.status.state).toBe("accepted");
  });

  it("loop: two fix rounds then escalation", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(1, 2), score(2, 1), { write: { "score.txt": "2 1\n", "extra.txt": "x" } }],
      reviewer: [
        review("fix", [must("R1.1", "first", "score.txt:1")]),
        review("fix", [must("R2.1", "second", "score.txt:2")]),
        review("fix", [must("R3.1", "third", "score.txt:3")]),
        review("accept"),
      ],
      escalation: [score(3, 0)],
    });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", round: 4, verdicts: ["fix", "fix", "fix", "accept"] });
    expect(Object.keys(r.status.snapshots)).toEqual(expect.arrayContaining(["start", "build", "fix-1", "fix-2", "escalate"]));
    const es = await entries(r.runId);
    expect(count(es, "implementer")).toBe(3);
    expect(count(es, "escalation")).toBe(1);
    expect(count(es, "reviewer")).toBe(4);
    expect(logs.join("\n")).toMatch(/no fix rounds left/);
  });

  it("loop: hard plan skips implementer when gate on", async () => {
    const r = await run({ planner: [{ output: PLAN("hard") }], implementer: [], reviewer: [review("accept")], escalation: [score(3, 0)] });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", round: 1 });
    expect(r.status.snapshots.build).toBeUndefined();
    expect(r.status.snapshots.escalate).toBeDefined();
    const es = await entries(r.runId);
    expect(count(es, "implementer")).toBe(0);
    expect(count(es, "escalation")).toBe(1);
  });

  it("loop: a helper on a role whose agent can't take one warns once at run start and the run continues", async () => {
    await config({ escalation: false });
    const file = join(root, ".pairloop", "config.yaml");
    const text = await readFile(file, "utf8");
    await writeFile(
      file,
      text.replace("implementer: { agent: codex }", "implementer: { agent: codex, helper: { endpoint: 'http://localhost:11434/v1', model: qwen } }"),
    );
    await run({ planner: [{ output: PLAN("hard") }], escalation: null });
    const warns = logs.filter((l) => l.includes("can't use a helper yet"));
    expect(warns).toEqual(["warning: implementer: codex can't use a helper yet; it will be ignored"]);
  });

  it("loop: hard plan with escalation none stops exit 3", async () => {
    await config({ escalation: false });
    const r = await run({ planner: [{ output: PLAN("hard") }], escalation: null });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", step: "gate" });
    expect(r.status.reason).toMatch(/hard/);
  });

  it("loop: escalated run whose final review still has must-fix stops exit 3", async () => {
    const r = await run({
      planner: [{ output: PLAN("hard") }],
      reviewer: [review("fix", [must("R1.1", "still failing")])],
      escalation: [score(1, 1)],
    });
    expect(r.exitCode).toBe(3);
    expect(r.status.state).toBe("stopped");
    expect(r.status.reason).toMatch(/final review/);
  });

  it("loop: an unreadable final review stops exit 3", async () => {
    const r = await run({
      planner: [{ output: PLAN("hard") }],
      reviewer: [{ output: "not json" }, { output: "still not json" }],
      escalation: [score(3, 0)],
    });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", verdicts: ["ask_human"] });
    expect(r.status.reason).toMatch(/final review/);
  });

  it("loop: a replan after resume keeps the human's edits in a snapshot", async () => {
    await config({ escalation: false });
    const first = await run({ planner: [{ output: PLAN() }], implementer: [score(1, 1)], reviewer: [review("ask_human")], escalation: null });
    expect(first.status).toMatchObject({ state: "stopped", step: "test" });

    await writeFile(join(root, "human.txt"), "my fix\n");
    const r = await resumeLoop(root, first.runId, {
      agents: agents({
        planner: [{ output: PLAN() }],
        implementer: [score(3, 0)],
        reviewer: [review("fix", [], { plan_issues: ["wrong approach"] }), review("accept")],
        escalation: null,
      }),
      log: (m) => logs.push(m),
    });
    expect(r.exitCode).toBe(0);
    expect(r.status.replans).toBe(1);
    expect(existsSync(join(root, "human.txt"))).toBe(false);
    const kept = r.status.snapshots["before-replan"];
    expect(kept).toBe(`refs/pairloop/${r.runId}/before-replan`);
    expect(await git("show", `${kept}:human.txt`)).toBe("my fix");
    expect(logs.join("\n")).toContain(`pairloop restore ${r.runId} before-replan`);
  });

  it("loop: what the plan does otherwise than the prompt is said before the build and again at the end, and a replan replaces it", async () => {
    const differs = (what: string) => PLAN().replace("## Difficulty", `## Differs from the prompt\n- ${what}\n\n## Difficulty`);
    await config();
    const r = await run({
      planner: [{ output: differs("No template here, so the role goes in the stack.") }, { output: differs("The template is left alone.") }],
      implementer: [score(3, 0), score(4, 0)],
      reviewer: [review("replan", [], { plan_issues: ["wrong place"] }), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const said = logs.indexOf("[plan] the plan differs from your prompt: No template here, so the role goes in the stack.");
    expect(said).toBeGreaterThan(-1);
    expect(said).toBeLessThan(logs.findIndex((l) => l.startsWith("[build]")));
    expect(r.status.notes).toEqual([{ title: "the plan differs from your prompt: The template is left alone.", detail: "" }]);
    expect(logs.slice(logs.indexOf("Notes for you:")).slice(0, 2)).toEqual(["Notes for you:", "- the plan differs from your prompt: The template is left alone."]);
  });

  it("loop: replan once then ask human", async () => {
    const r = await run({
      planner: [{ output: PLAN() }, { output: PLAN() }],
      implementer: [{ write: { "a.txt": "first" } }, { write: { "b.txt": "second" } }],
      reviewer: [review("fix", [], { plan_issues: ["plan misses the edge case"] }), review("replan", [], { plan_issues: ["still wrong"] })],
    });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", replans: 1, verdicts: ["replan", "replan"] });
    expect(r.status.reason).toMatch(/still wrong|replan/);
    const dir = join(root, ".pairloop", "runs", r.runId);
    expect(await readFile(join(dir, "plan-prompt.md"), "utf8")).toContain("plan misses the edge case");
    // the replanned build started from the starting state; the first attempt stays in its snapshot
    expect(existsSync(join(root, "a.txt"))).toBe(false);
    expect(existsSync(join(root, "b.txt"))).toBe(true);
    expect(r.status.snapshots.build).toBeDefined();
  });

  it("loop: implementer that changes nothing triggers stuck", async () => {
    await config({ escalation: false });
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(1, 1), {}],
      reviewer: [review("fix", [must("R1.1", "one test fails")])],
      escalation: null,
    });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", step: "fix" });
    expect(r.status.reason).toMatch(/no change/);
  });

  it("loop: a repeated must-fix escalates early", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(1, 1), score(2, 1)],
      reviewer: [review("fix", [must("R1.1", "the parser drops the last line")]), review("fix", [must("R2.1", "The parser drops the last line", "x.ts:9")]), review("accept")],
      escalation: [score(3, 0)],
    });
    expect(r.exitCode).toBe(0);
    const es = await entries(r.runId);
    expect(count(es, "implementer")).toBe(2); // one fix round of two, then escalation
    expect(count(es, "escalation")).toBe(1);
    expect(logs.join("\n")).toMatch(/repeated: R2\.1/);
  });

  it("loop: agent failure ends in error, exit 1, with stderr in the reason and the output saved; resume continues", async () => {
    const stderr = ["first", "", "second", "third", "fourth", "fifth", "x".repeat(400), ""].join("\n");
    const r = await run({ planner: [{ output: PLAN() }], implementer: [{ exitCode: 2, stdout: "did some work", stderr }] });
    expect(r.exitCode).toBe(1);
    expect(r.status).toMatchObject({ state: "error", step: "build" });
    expect(r.status.reason).toMatch(/^implementer failed: exited with code 2/);
    expect(r.status.reason).toContain("second\nthird\nfourth\nfifth\n" + "x".repeat(300));
    expect(r.status.reason).not.toContain("first");
    expect(r.status.reason).not.toContain("x".repeat(301));
    const out = await readFile(join(root, ".pairloop", "runs", r.runId, "build-1.out.txt"), "utf8");
    expect(out).toContain("did some work");
    expect(out).toContain("first");

    const again = await resumeLoop(root, r.runId, { agents: agents({ implementer: [score(3, 0)], reviewer: [review("accept")] }), log: (m) => logs.push(m) });
    expect(again.exitCode).toBe(0);
  });

  describe("a failed step says what went wrong", () => {
    const servers: Server[] = [];
    afterEach(async () => {
      delete process.env.PAIRLOOP_TEST_KEY;
      for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    });
    async function answer(status: number, body: string): Promise<string> {
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(body);
        });
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    }
    /** The run's log after "Error during", and the build step's saved output. */
    async function failed(implementer: Agent) {
      const r = await run({ planner: [{ output: PLAN() }], implementer });
      expect(r.exitCode).toBe(1);
      expect(r.status).toMatchObject({ state: "error", step: "build" });
      const lines = logs.join("\n").split("\n");
      const tail = lines.slice(lines.findIndex((l) => l.startsWith("Error during build: ")));
      const out = await readFile(join(root, ".pairloop", "runs", r.runId, "build-1.out.txt"), "utf8");
      return { r, tail, out, error: out.split("## error\n\n")[1]?.trim() };
    }
    const seeAndResume = (tail: string[], id: string) => {
      expect(tail[1]).toBe(`see ${join(root, ".pairloop", "runs", id, "build-1.out.txt")}`);
      expect(tail[2]).toBe(`Fix the cause, then pairloop resume ${id} runs build again.`);
    };

    /** An endpoint that answers every request with `text`, as a plain JSON chat completion; counts the requests. */
    async function says(text: string): Promise<{ base: string; asked: () => number }> {
      let n = 0;
      const server = createServer((req, res) => {
        req.resume();
        req.on("end", () => {
          n++;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: "stop" }] }));
        });
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, asked: () => n };
    }

    it("handover: a build whose edits can't be applied goes to the escalation agent, and the run carries on to test and review", async () => {
      const { base, asked } = await says("I would need to read more files first.");
      const r = await run({
        planner: [{ output: PLAN() }],
        implementer: new EndpointAgent({ endpoint: base, model: "m" }),
        escalation: [score(3, 0)],
        reviewer: [review("accept")],
      });
      expect(asked()).toBe(2); // the answer and its one retry
      expect(r.exitCode).toBe(0);
      expect(r.status).toMatchObject({ state: "accepted", round: 1, verdicts: ["accept"] });
      // the note went to the escalation prompt and goes once that entry has made its round
      expect(r.status.handed_over).toBeUndefined();
      expect(r.status.rounds?.map((x) => x.label)).toEqual(["escalate"]);
      expect(logs).toContain("[build] the implementer's edits couldn't be applied; handing this to fake");
      const es = await entries(r.runId);
      expect(es.map((e) => e.role)).toEqual(["planner", "implementer", "escalation", "tests", "reviewer"]);
      expect(es.find((e) => e.role === "escalation")?.note).toBe("the implementer's edits couldn't be applied");
      const prompt = await readFile(join(root, ".pairloop", "runs", r.runId, "escalate-prompt.md"), "utf8");
      expect(prompt).toContain("## Why the implementer stopped\n\nIts edits couldn't be applied, so nothing it wrote in its last step was kept:\n\nno FILE or EDIT blocks in the reply");
    });

    it("handover: a fix whose edits can't be applied goes to the escalation agent with the latest findings", async () => {
      const { base } = await says("=== EDIT: score.txt ===\n<<<<<<< SEARCH\nnot in the file\n=======\n3 0\n>>>>>>> REPLACE\n=== END EDIT ===\n");
      let calls = 0;
      const endpoint = new EndpointAgent({ endpoint: base, model: "m" });
      const implementer: Agent = { name: "endpoint", run: (t) => (calls++ === 0 ? new FakeAgent([score(2, 1)]).run(t) : endpoint.run(t)) };
      const r = await run({
        planner: [{ output: PLAN() }],
        implementer,
        escalation: [score(3, 0)],
        reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
      });
      expect(r.exitCode).toBe(0);
      expect(r.status.rounds?.map((x) => x.label)).toEqual(["build", "escalate"]);
      expect(logs).toContain("[fix] the implementer's edits couldn't be applied; handing this to fake");
      const prompt = await readFile(join(root, ".pairloop", "runs", r.runId, "escalate-prompt.md"), "utf8");
      expect(prompt).toContain("R1.1 one test fails");
      expect(prompt).toContain("the edits could not be applied after one retry, so nothing was written:\n- score.txt: the SEARCH text isn't in score.txt");
    });

    it("handover: with no escalation agent, edits that can't be applied still end the run in error", async () => {
      await config({ escalation: false });
      const { base } = await says("no blocks here");
      const r = await run({ planner: [{ output: PLAN() }], implementer: new EndpointAgent({ endpoint: base, model: "m" }), escalation: null });
      expect(r.exitCode).toBe(1);
      expect(r.status).toMatchObject({ state: "error", step: "build", reason: "implementer failed: no FILE or EDIT blocks in the reply" });
      expect(r.status.handed_over).toBeUndefined();
    });

    it("handover: an endpoint that refuses the connection is never escalated, even with an escalation agent", async () => {
      // an empty script: escalating would fail the run with "fake agent script exhausted" instead
      const r = await run({ planner: [{ output: PLAN() }], implementer: new EndpointAgent({ endpoint: "http://127.0.0.1:1/v1", model: "m" }), escalation: [] });
      expect(r.exitCode).toBe(1);
      expect(r.status.reason).toBe("implementer failed: no answer from http://127.0.0.1:1/v1 (connection refused)");
      expect((await entries(r.runId)).map((e) => e.role)).toEqual(["planner", "implementer"]);
      expect(logs.some((l) => l.includes("handing this to"))).toBe(false);
    });

    it("an endpoint that refuses the connection names the endpoint and the reason", async () => {
      const { r, tail, error } = await failed(new EndpointAgent({ endpoint: "http://alice:s3cret-pw@127.0.0.1:1/v1", model: "m" }));
      expect(tail[0]).toBe("Error during build: implementer failed: no answer from http://127.0.0.1:1/v1 (connection refused)");
      seeAndResume(tail, r.runId);
      expect(error).toBe("no answer from http://127.0.0.1:1/v1 (connection refused)");
      expect(JSON.stringify(logs)).not.toContain("s3cret");
    });

    it("an endpoint that answers 500 gives the status and the first line of the body, scrubbed", async () => {
      process.env.PAIRLOOP_TEST_KEY = "sk-five-hundred";
      const base = await answer(500, "model crashed for sk-five-hundred\nstack line 1\nstack line 2");
      const { r, tail, out, error } = await failed(new EndpointAgent({ endpoint: base, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }));
      expect(tail[0]).toBe("Error during build: implementer failed: HTTP 500: model crashed for [redacted]");
      seeAndResume(tail, r.runId);
      expect(error).toBe("HTTP 500: model crashed for [redacted]");
      expect(JSON.stringify(logs) + out).not.toContain("sk-five-hundred");
    });

    it("a command agent that exits 2 gives the exit code and its last stderr lines, scrubbed and capped", async () => {
      process.env.PAIRLOOP_TEST_KEY = "sk-cmd-secret";
      const script = `for (let i = 1; i <= 8; i++) console.error("line " + i); console.error("auth sk-cmd-secret refused"); console.error("y".repeat(600)); process.exit(2)`;
      const agent = templateAgent("tool", { read_only: [], edit: [process.execPath, "-e", script] }, { agent: "tool", api_key_env: "PAIRLOOP_TEST_KEY" } as never);
      const { r, tail, out, error } = await failed(agent);
      const cause = tail.slice(0, tail.findIndex((l) => l.startsWith("see ")));
      const text = cause.join("\n");
      expect(cause[0]).toBe("Error during build: implementer failed: exited with code 2");
      expect(text).toContain("auth [redacted] refused");
      expect(text).not.toContain("line 1\n");
      expect(text.length).toBeLessThanOrEqual("Error during build: implementer failed: exited with code 2\n".length + 500);
      seeAndResume(tail.slice(cause.length - 1), r.runId);
      expect(error).toBe(r.status.reason!.replace(/^implementer failed: /, ""));
      expect(JSON.stringify(logs) + out).not.toContain("sk-cmd-secret");
    });

    it("a missing program is named", async () => {
      const agent = templateAgent("tool", { read_only: [], edit: ["pairloop-no-such-tool", "{prompt_file}"] }, { agent: "tool" } as never);
      const { r, tail } = await failed(agent);
      expect(tail[0]).toBe("Error during build: implementer failed: pairloop-no-such-tool was not found; is it installed and on PATH?");
      seeAndResume(tail, r.runId);
    });
  });

  it("loop: a planner that fails is an error, not a stop", async () => {
    const r = await run({ planner: [{ exitCode: 1, stderr: "planner blew up" }] });
    expect(r.exitCode).toBe(1);
    expect(r.status).toMatchObject({ state: "error", step: "plan" });
    expect(r.status.reason).toContain("planner blew up");
    expect(existsSync(join(root, ".pairloop", "runs", r.runId, "plan-1.out.txt"))).toBe(true);
  });

  it("loop: a reviewer that fails is an error, not a stop", async () => {
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [{ exitCode: 4, stderr: "rate limited" }] });
    expect(r.exitCode).toBe(1);
    expect(r.status).toMatchObject({ state: "error", step: "review" });
    expect(r.status.reason).toContain("rate limited");
    expect(existsSync(join(root, ".pairloop", "runs", r.runId, "review-1.out.txt"))).toBe(true);
  });

  it("loop: plan still invalid after the retry stops exit 3", async () => {
    const r = await run({ planner: [{ output: "no headings" }, { output: "still none" }] });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", step: "plan" });
    expect(r.status.reason).toMatch(/Plan is not valid/);
  });

  it("loop: a reviewer that edits files is undone and stops the run", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(3, 0)],
      reviewer: [{ ...review("accept"), write: { "sneaky.txt": "x", "score.txt": "9 0\n" } }],
    });
    expect(r.exitCode).toBe(3);
    expect(r.status.state).toBe("stopped");
    expect(r.status.reason).toBe("reviewer changed files in a read-only step");
    expect(existsSync(join(root, "sneaky.txt"))).toBe(false);
    expect(await readFile(join(root, "score.txt"), "utf8")).toBe("3 0\n");
  });

  /** A reviewer that aborts the run as soon as it is called. */
  function abortingReviewer(ac: AbortController): Agent {
    const inner = new FakeAgent([{ ...review("accept"), delayMs: 1000 }]);
    return { name: "fake", run: (task: AgentTask) => (ac.abort(), inner.run(task)) };
  }

  it("loop: abort signal saves interrupted state and releases lock", async () => {
    const ac = new AbortController();
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: abortingReviewer(ac) }, ac.signal);
    expect(r.exitCode).toBe(1);
    expect(r.status).toMatchObject({ state: "interrupted", step: "review", round: 1 });
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "status.json"), "utf8"));
    expect(saved).toMatchObject({ state: "interrupted", step: "review" });
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("loop: resume continues from review step", async () => {
    const ac = new AbortController();
    const first = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: abortingReviewer(ac) }, ac.signal);
    expect(first.status.step).toBe("review");

    const r = await resumeLoop(root, first.runId, { agents: agents({ reviewer: [review("accept")] }), log: (m) => logs.push(m) });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", step: "done", round: 1, verdicts: ["accept"] });
    const es = await entries(r.runId);
    expect(count(es, "planner")).toBe(1);
    expect(count(es, "implementer")).toBe(1);
    expect(count(es, "tests")).toBe(1);
    // the reviewer saw the test result saved before the interruption
    expect(await readFile(join(root, ".pairloop", "runs", r.runId, "review-prompt-1.md"), "utf8")).toContain("passed: 3");

    await expect(resumeLoop(root, first.runId, { agents: agents({}) })).rejects.toThrow(/accepted/);
  });

  it("loop: resume restarts an interrupted build from its starting point", async () => {
    const ac = new AbortController();
    const inner = new FakeAgent([{ write: { "half.txt": "x" }, delayMs: 0 }]);
    const implementer: Agent = {
      name: "fake",
      run: async (task) => {
        const res = await inner.run(task);
        ac.abort();
        return { ...res, ok: false, error: "aborted" };
      },
    };
    const first = await run({ planner: [{ output: PLAN() }], implementer }, ac.signal);
    expect(first.status).toMatchObject({ state: "interrupted", step: "build" });
    expect(existsSync(join(root, "half.txt"))).toBe(true);

    const r = await resumeLoop(root, first.runId, {
      agents: agents({ implementer: [score(3, 0)], reviewer: [review("accept")] }),
      log: (m) => logs.push(m),
    });
    expect(r.exitCode).toBe(0);
    expect(existsSync(join(root, "half.txt"))).toBe(false);
    expect(r.status.snapshots["before-resume"]).toBeDefined();
  });

  it("loop: dirty tree refused when require_clean", async () => {
    await writeFile(join(root, "dirty.txt"), "x");
    await expect(run({ planner: [{ output: PLAN() }] })).rejects.toThrow(RunRefused);
    expect(await latestRun(root)).toBeNull();
  });

  it("loop: never creates commits on HEAD", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(await git("rev-parse", "HEAD")).toBe(head);
    expect(await git("for-each-ref", "refs/heads", "refs/tags")).toBe(branches);
    expect(await git("diff", "--cached", "--name-only")).toBe("");
    expect(await git("status", "--porcelain")).toContain("score.txt");
    const refs = await git("for-each-ref", "--format=%(refname)", `refs/pairloop/${r.runId}`);
    expect(refs.split("\n")).toEqual(expect.arrayContaining([`refs/pairloop/${r.runId}/start`, `refs/pairloop/${r.runId}/build`, `refs/pairloop/${r.runId}/fix-1`]));
    expect(r.status.base_ref).toBe(head);
  });

  it("loop: best round message when final is worse", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(3, 1), score(2, 0)],
      reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(logs).toContain(`Round build passed more tests; pairloop restore ${r.runId} build brings it back.`);
  });

  it("loop: summary sums known costs from the log", async () => {
    const priced = (inner: Agent, cost: number): Agent => ({ name: "fake", run: async (t) => ({ ...(await inner.run(t)), costUsd: cost }) });
    const r = await run({
      planner: priced(new FakeAgent([{ output: PLAN() }]), 0.25),
      implementer: [score(3, 0)],
      reviewer: priced(new FakeAgent([review("accept")]), 0.5),
    });
    expect(r.exitCode).toBe(0);
    expect(logs.join("\n")).toMatch(/\$0\.75/);
    const dirs = await readdir(join(root, ".pairloop", "runs"));
    expect(dirs).toEqual([r.runId]);
  });

  it("loop: a resumed run drops the cost its earlier stop saved, so a hard exit can't freeze the lower figure", async () => {
    await config({ escalation: false });
    const priced = (inner: Agent, cost: number): Agent => ({ name: "fake", run: async (t) => ({ ...(await inner.run(t)), costUsd: cost }) });
    const first = await run({ planner: priced(new FakeAgent([{ output: PLAN() }]), 0.25), implementer: [score(1, 1)], reviewer: [review("ask_human")], escalation: null });
    const statusFile = join(root, ".pairloop", "runs", first.runId, "status.json");
    expect(JSON.parse(await readFile(statusFile, "utf8")).cost.listUsd).toBeCloseTo(0.25);
    let seen: { state: string; cost?: unknown } | undefined;
    const spy: Agent = {
      name: "fake",
      run: async (t) => {
        seen ??= JSON.parse(await readFile(statusFile, "utf8"));
        return new FakeAgent([score(3, 0)]).run(t);
      },
    };
    await resumeLoop(root, first.runId, { agents: agents({ planner: [{ output: PLAN() }], implementer: spy, reviewer: [review("accept")], escalation: null }), log: (m) => logs.push(m) });
    expect(seen?.state).toBe("running");
    expect(seen?.cost).toBeUndefined();
  });

  it("loop: an accept with failing tests becomes a fix round with a Tests fail finding", async () => {
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      reviewer: [review("accept"), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(r.status).toMatchObject({ state: "accepted", round: 2, verdicts: ["fix", "accept"] });
    const dir = join(root, ".pairloop", "runs", r.runId);
    const findings = JSON.parse(await readFile(join(dir, "findings-1.json"), "utf8"));
    expect(findings.findings).toEqual([expect.objectContaining({ severity: "must_fix", title: "Tests fail", check: "node check.mjs" })]);
    expect(await readFile(join(dir, "fix-prompt-1.md"), "utf8")).toContain("Tests fail");
  });

  it("loop: failing tests with no rounds and no escalation never accept", async () => {
    await config({ rounds: 0, escalation: false });
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(2, 1)], reviewer: [review("accept")], escalation: null });
    expect(r.exitCode).toBe(3);
    expect(r.status.state).toBe("stopped");
    expect(r.status.reason).toMatch(/no fix rounds left/);
  });

  it("loop: findings that could not be verified are listed at the end and in status.json", async () => {
    const odd: F = { ...must("R1.1", "looks risky"), check: "rm -rf build" };
    const refuted: F = must("R1.2", "already fine");
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("fix", [odd, refuted])] });
    expect(r.exitCode).toBe(0);
    expect(r.status.unverified).toEqual([{ id: "R1.1", title: "looks risky" }]);
    expect(logs).toContain("1 finding could not be verified: R1.1 looks risky");
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "status.json"), "utf8"));
    expect(saved.unverified).toEqual([{ id: "R1.1", title: "looks risky" }]);
  });

  it("loop: an agent that commits stops the run and says how to undo it", async () => {
    const committer: Agent = {
      name: "fake",
      run: async (task) => {
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        await git("add", "score.txt");
        await git("commit", "-q", "-m", "agent work");
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ planner: [{ output: PLAN() }], implementer: committer });
    const sha = await git("rev-parse", "--short", "HEAD");
    // put the repo back so the shared checks after each test hold; pairloop itself must not undo it
    expect(await git("log", "-1", "--format=%s")).toBe("agent work");
    await git("reset", "-q", "--soft", head);
    await git("reset", "-q");
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", step: "build" });
    expect(r.status.reason).toBe(
      `implementer made a commit (${sha} agent work); pairloop never commits — undo it with git reset --soft ${head} if that wasn't intended`,
    );
  });

  it("loop: a reviewer that commits is caught too", async () => {
    const committer: Agent = {
      name: "fake",
      run: async (task) => {
        await git("commit", "-q", "--allow-empty", "-m", "review note");
        return new FakeAgent([review("accept")]).run(task);
      },
    };
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: committer });
    await git("reset", "-q", "--soft", head);
    expect(r.exitCode).toBe(3);
    expect(r.status.reason).toMatch(/^reviewer made a commit/);
  });

  it("loop: unknown config keys are logged when the run starts", async () => {
    await writeFile(join(root, ".pairloop", "config.yaml"), (await readFile(join(root, ".pairloop", "config.yaml"), "utf8")) + "colour: blue\n");
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(logs[0]).toBe("warning: .pairloop/config.yaml: unknown key colour is ignored");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("loop: a failed start snapshot leaves no run folder behind", async () => {
    await writeFile(join(root, ".pairloop", "config.yaml"), (await readFile(join(root, ".pairloop", "config.yaml"), "utf8")) + "git: { require_clean: false }\n");
    await writeFile(join(root, "unreadable.txt"), "x");
    await chmod(join(root, "unreadable.txt"), 0o000);
    try {
      await expect(run({ planner: [{ output: PLAN() }] })).rejects.toThrow();
      expect(await latestRun(root)).toBeNull();
    } finally {
      await chmod(join(root, "unreadable.txt"), 0o644);
      await rm(join(root, "unreadable.txt"));
    }
  });
  describe("the tests before any change", () => {
    const runDirOf = (id: string) => join(root, ".pairloop", "runs", id);

    it("baseline: tests that can't run stop a new run with exit 3 before any agent works, and say why and what to do", async () => {
      await config({ baseline: true });
      await brokenEnvironment();
      // no step may run: an empty script fails the run with exit 1 if one is called
      const r = await run({ planner: [], implementer: [], reviewer: [] });
      expect(r.exitCode).toBe(3);
      expect(r.status).toMatchObject({ state: "stopped", step: "plan", round: 0, baseline_due: true, baseline_environment: true, baseline: { ran: true, exitCode: 127 } });
      expect(r.status.reason).toBe("the tests can't run before any change");
      expect(existsSync(join(runDirOf(r.runId), "tests-0.txt"))).toBe(true);
      const es = await entries(r.runId);
      expect(es.map((e) => [e.role, e.step, e.note])).toEqual([["tests", "test", "baseline"]]);
      expect(logs).toContain("[test] before any change: node check.mjs");
      expect(logs.find((l) => l.startsWith("[test] before any change: failed (exit 127) in "))).toMatch(/ — see .*tests-0\.txt$/);
      const at = logs.indexOf("Your tests fail before any change, so pairloop can't tell whether its change works.");
      expect(at).toBeGreaterThan(0);
      // the cause comes just before: the command, its exit code and the last lines of its output
      expect(logs[at - 1]).toBe("`node check.mjs` exited with code 127\nsh: vitest: command not found");
      expect(logs[at + 1]).toBe(`Run ${r.runId} stopped: the tests can't run before any change`);
      expect(logs.some((l) => l.startsWith("Install dependencies"))).toBe(false);
      expect(logs.some((l) => l.startsWith("[plan]"))).toBe(false);
      // nothing was changed, so the last line says to start again, not to resume or restore
      expect(logs.at(-1)).toBe("Fix that, then run the same prompt again (or add --allow-failing-tests to go ahead anyway).");
      expect(logs.filter((l) => /\b(?:resume|restore)\b/.test(l))).toEqual([]);
    });

    it("baseline: the whole output is judged, so a missing tool said before 200 more lines still stops the run", async () => {
      await config({ baseline: true });
      const file = join(root, ".pairloop", "config.yaml");
      const noisy = `node -e "console.log('sh: vitest: command not found'); for (let i = 0; i < 300; i++) console.log('line ' + i); process.exit(1)"`;
      await writeFile(file, (await readFile(file, "utf8")).replace('command: "node check.mjs"', `command: ${JSON.stringify(noisy)}`));
      await commitSetup();
      const r = await run({ planner: [], implementer: [], reviewer: [] });
      expect(r.exitCode).toBe(3);
      expect(r.status).toMatchObject({ state: "stopped", baseline_environment: true, baseline: { exitCode: 1, environment: true } });
    });

    it("baseline: tests that don't finish stop the run with exit 3, even with --allow-failing-tests, and say which settings to change", async () => {
      await config({ baseline: true });
      const file = join(root, ".pairloop", "config.yaml");
      const text = (await readFile(file, "utf8")).replace('command: "node check.mjs", timeout_s: 30', 'command: "node -e \\"setTimeout(() => {}, 20000)\\"", timeout_s: 1');
      await writeFile(file, text);
      await commitSetup();
      for (const allowFailingTests of [false, true]) {
        logs = [];
        const r = await runLoop(root, "make the tests pass", { agents: agents({ planner: [], implementer: [], reviewer: [] }), log: (m) => logs.push(m), allowFailingTests });
        expect(r.exitCode).toBe(3);
        expect(r.status).toMatchObject({ state: "stopped", step: "plan", baseline_due: true, baseline: { timedOut: true }, reason: "the tests didn't finish before any change" });
        expect(logs.find((l) => l.startsWith("[test] before any change: timed out after "))).toBeDefined();
        expect(logs.at(-1)).toBe(
          "Your tests didn't finish within 1s before any change (a watch mode or a hang?). Fix tests.command (for example add --run, or CI=1), or raise tests.timeout_s.",
        );
        expect(logs.some((l) => l.startsWith("[plan]"))).toBe(false);
      }
    });

    it("baseline: a missing tool in a pnpm project adds the install hint", async () => {
      await config({ baseline: true });
      const file = join(root, ".pairloop", "config.yaml");
      await writeFile(file, (await readFile(file, "utf8")).replace('command: "node check.mjs"', 'command: "echo \'sh: vitest: command not found\'; exit 127"'));
      await writeFile(join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
      await commitSetup();
      const r = await run({ planner: [], implementer: [], reviewer: [] });
      expect(r.exitCode).toBe(3);
      expect(logs.at(logs.indexOf("Your tests fail before any change, so pairloop can't tell whether its change works.") + 1)).toBe("Install dependencies: pnpm install");
    });

    it("baseline: Raj's pnpm output (vitest: command not found, node_modules missing) stops the run", async () => {
      await config({ baseline: true });
      const out = join(import.meta.dirname, "..", "fixtures", "baseline", "pnpm-vitest-missing.txt");
      const file = join(root, ".pairloop", "config.yaml");
      await writeFile(file, (await readFile(file, "utf8")).replace('command: "node check.mjs"', `command: "cat '${out}'; exit 1"`));
      await commitSetup();
      const r = await run({ planner: [], implementer: [], reviewer: [] });
      expect(r.exitCode).toBe(3);
      expect(r.status.reason).toBe("the tests can't run before any change");
    });

    it("baseline: Python's ModuleNotFoundError stops the run", async () => {
      await config({ baseline: true });
      const file = join(root, ".pairloop", "config.yaml");
      await writeFile(file, (await readFile(file, "utf8")).replace('command: "node check.mjs"', `command: "echo \\"E   ModuleNotFoundError: No module named 'requests'\\"; exit 2"`));
      await commitSetup();
      const r = await run({ planner: [], implementer: [], reviewer: [] });
      expect(r.exitCode).toBe(3);
      expect(r.status).toMatchObject({ state: "stopped", baseline_environment: true, baseline: { exitCode: 2 } });
      expect(logs.some((l) => l.startsWith("[plan]"))).toBe(false);
    });

    it("baseline: tests that ran and failed carry on, still gate the run, and it ends accepted once the implementer fixes them", async () => {
      await config({ baseline: true });
      // check.mjs fails with an assertion-style count until score.txt says otherwise
      const r = await run({
        planner: [{ output: PLAN() }],
        implementer: [score(2, 1), score(3, 0)],
        reviewer: [review("accept"), review("accept")],
      });
      expect(r.exitCode).toBe(0);
      expect(r.status).toMatchObject({ state: "accepted", baseline: { exitCode: 1, passed: 0, failed: 1 } });
      expect(r.status.baseline_environment).toBeUndefined();
      expect(r.status.baseline_due).toBeUndefined();
      expect(logs.find((l) => l.startsWith("[test] before any change: failed"))).toMatch(
        /^\[test\] before any change: failed \(exit 1\) in \d+\.\ds; carrying on, since your prompt may be about these failures$/,
      );
      // the reviewer accepted with one test still failing; the tests held the run back for a fix round all the same
      expect(r.status.verdicts).toEqual(["fix", "accept"]);
      const prompt = await readFile(join(runDirOf(r.runId), "review-prompt-1.md"), "utf8");
      expect(prompt).toContain("## Tests before the change");
      expect(prompt).toContain("Some tests already failed before the change (above); the prompt may be about them.");
      expect(r.status.notes).toBeUndefined();
    });

    it("baseline: passing tests are recorded as round 0 and the run goes on to plan", async () => {
      await config({ baseline: true });
      await writeFile(join(root, "score.txt"), "1 0\n");
      await commitSetup();
      const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
      expect(r.exitCode).toBe(0);
      expect(r.status.baseline).toMatchObject({ ran: true, exitCode: 0, passed: 1, failed: 0 });
      expect(r.status.baseline_due).toBeUndefined();
      expect((await entries(r.runId)).map((e) => e.role)).toEqual(["tests", "planner", "implementer", "tests", "reviewer"]);
      expect(await readFile(join(runDirOf(r.runId), "tests-0.txt"), "utf8")).toBe("Tests: 1 passed, 0 failed");
      expect(logs.find((l) => l.startsWith("[test] before any change: passed in "))).toMatch(/^\[test\] before any change: passed in \d+\.\ds$/);
    });

    it("baseline: --allow-failing-tests carries on past tests that can't run, and while they still can't they don't hold the run back", async () => {
      await config({ baseline: true });
      // nothing the run writes installs the test runner
      await brokenEnvironment("installed.txt");
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({ planner: [{ output: PLAN() }], implementer: [score(2, 1)], reviewer: [review("accept")] }),
        log: (m) => logs.push(m),
        allowFailingTests: true,
      });
      expect(r.exitCode).toBe(0);
      expect(r.status).toMatchObject({ state: "accepted", allow_failing_tests: true, baseline_environment: true, baseline: { exitCode: 127 }, verdicts: ["accept"] });
      expect(r.status.rounds.at(-1)!.tests).toMatchObject({ exitCode: 127, environment: true });
      expect(logs).toContain("[test] carrying on (--allow-failing-tests): while these tests still can't run they won't hold this run back; once they run, they gate it as usual");
    });

    it("baseline: --allow-failing-tests: once the tests run (say after an install) they gate the run like any others", async () => {
      await config({ baseline: true });
      // the build's write of score.txt is what lets the tests run; they then fail, 2 passed and 1 failed
      await brokenEnvironment();
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({ planner: [{ output: PLAN() }], implementer: [score(2, 1), score(3, 0)], reviewer: [review("accept"), review("accept")] }),
        log: (m) => logs.push(m),
        allowFailingTests: true,
      });
      expect(r.exitCode).toBe(0);
      expect(r.status).toMatchObject({ state: "accepted", baseline_environment: true, baseline: { exitCode: 127 } });
      // the reviewer accepted with a test failing; the tests held the run back for a fix round all the same
      expect(r.status.verdicts).toEqual(["fix", "accept"]);
      expect(r.status.rounds.map((x) => x.tests?.exitCode)).toEqual([1, 0]);
    });

    it("baseline: tests.baseline false skips the check", async () => {
      await config({ baseline: false });
      const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
      expect(r.exitCode).toBe(0);
      expect(r.status.baseline).toBeUndefined();
      expect(existsSync(join(runDirOf(r.runId), "tests-0.txt"))).toBe(false);
    });

    it("baseline: resuming a run the check stopped checks again; once it passes the run goes on", async () => {
      await config({ baseline: true });
      await brokenEnvironment();
      const stopped = await run({ planner: [], implementer: [], reviewer: [] });
      expect(stopped.exitCode).toBe(3);
      await writeFile(join(root, "score.txt"), "1 0\n"); // the person fixes the suite
      logs = [];
      const r = await resumeLoop(root, stopped.runId, {
        agents: agents({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] }),
        log: (m) => logs.push(m),
      });
      expect(r.exitCode).toBe(0);
      expect(r.status.baseline).toMatchObject({ exitCode: 0 });
      expect(r.status.baseline_environment).toBeUndefined();
      expect(logs.some((l) => l.startsWith("[test] before any change: passed"))).toBe(true);
    });

    it("baseline: resuming a run from before the check never runs it", async () => {
      await config({ baseline: true });
      // a plan that can't be read stops the run at plan; dropping the mark makes it a run from an older version
      const stopped = await run({ planner: [{ output: "no plan" }, { output: "still no plan" }] }).catch(() => null);
      const id = stopped?.runId ?? (await latestRun(root))!;
      const dir = runDirOf(id);
      const st = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
      delete st.baseline_due;
      delete st.baseline;
      st.state = "stopped";
      await writeFile(join(dir, "status.json"), JSON.stringify(st));
      await rm(join(dir, "tests-0.txt"), { force: true });
      await rm(join(dir, "log.jsonl"), { force: true });
      const r = await resumeLoop(root, id, {
        agents: agents({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] }),
        log: (m) => logs.push(m),
      });
      expect(r.exitCode).toBe(0);
      expect(existsSync(join(dir, "tests-0.txt"))).toBe(false);
      expect((await entries(id)).map((e) => e.role)).toEqual(["planner", "implementer", "tests", "reviewer"]);
    });
  });

  describe("notes for the person", () => {
    const note = (title: string, detail = "d") => ({ title, detail });

    it("notes: kept out of the fix prompt, gathered across rounds once each, and printed before the last line", async () => {
      const r = await run({
        planner: [{ output: PLAN() }],
        implementer: [score(2, 1), score(3, 0)],
        reviewer: [
          review("fix", [must("R1.1", "one test fails")], { notes: [note("Install dependencies", "Run pnpm install at the repo root.")] }),
          review("accept", [], { notes: [note("Install dependencies", "said again"), note("CI is red on main")] }),
        ],
      });
      expect(r.exitCode).toBe(0);
      const fix = await readFile(join(root, ".pairloop", "runs", r.runId, "fix-prompt-1.md"), "utf8");
      expect(fix).not.toMatch(/Install dependencies|pnpm install/);
      expect(r.status.notes).toEqual([note("Install dependencies", "Run pnpm install at the repo root."), note("CI is red on main")]);
      const at = logs.indexOf("Notes for you:");
      expect(logs.slice(at, at + 3)).toEqual(["Notes for you:", "- Install dependencies: Run pnpm install at the repo root.", "- CI is red on main: d"]);
      // the line that says what to do next stays last
      expect(at).toBe(logs.length - 4);
    });

    it("notes: with tests that couldn't run before the change and still can't, a must-fix checked by the test command starts no fix round", async () => {
      await config({ baseline: true });
      await brokenEnvironment("installed.txt");
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({
          planner: [{ output: PLAN() }],
          implementer: [score(2, 1)],
          // the check is the whole test command, which failed before any change
          reviewer: [review("fix", [{ ...must("R1.1", "`node check.mjs` still fails"), problem: "three packages have no node_modules." }])],
        }),
        log: (m) => logs.push(m),
        allowFailingTests: true,
      });
      expect(r.exitCode).toBe(0);
      expect(r.status).toMatchObject({ state: "accepted", round: 1 });
      expect((await entries(r.runId)).filter((e) => e.role === "implementer" || e.role === "verify")).toHaveLength(1);
      expect(logs).toContain("[review] R1.1 `node check.mjs` still fails: the tests already failed before the change, so it goes in the notes for you");
      expect(logs).toContain("- `node check.mjs` still fails: three packages have no node_modules. The tests already failed before the change, so no fix round was started for this.");
      const saved = JSON.parse(await readFile(join(root, ".pairloop", "runs", r.runId, "findings-1.json"), "utf8"));
      expect(saved.findings).toEqual([]);
      expect(saved.notes).toHaveLength(1);
    });

    it("notes: once the tests run, a must-fix checked by the test command is settled by it and starts a fix round", async () => {
      await config({ baseline: true });
      await brokenEnvironment();
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({
          planner: [{ output: PLAN() }],
          implementer: [score(2, 1), score(3, 0)],
          reviewer: [review("fix", [must("R1.1", "`node check.mjs` still fails")]), review("accept")],
        }),
        log: (m) => logs.push(m),
        allowFailingTests: true,
      });
      expect(r.exitCode).toBe(0);
      expect(r.status.verdicts).toEqual(["fix", "accept"]);
      expect(r.status.notes).toBeUndefined();
      expect(logs.some((l) => l.includes("so it goes in the notes for you"))).toBe(false);
    });

    it("notes: a must-fix with its own narrower check still starts a fix round when the tests couldn't run before", async () => {
      await config({ baseline: true });
      await brokenEnvironment();
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({
          planner: [{ output: PLAN() }],
          implementer: [score(2, 1), score(3, 0)],
          reviewer: [review("fix", [{ ...must("R1.1", "score is wrong"), check: "node check.mjs --only-score" }]), review("accept")],
        }),
        log: (m) => logs.push(m),
        allowFailingTests: true,
      });
      expect(r.exitCode).toBe(0);
      expect(r.status.verdicts).toEqual(["fix", "accept"]);
      expect(r.status.notes).toBeUndefined();
    });
  });

  it("guard: commit hint on a repo with no commits says git reset --soft is not possible and suggests git update-ref -d HEAD", async () => {
    await expect(assertNoCommit(root, { commit: "", branch: "refs/heads/main" }, "implementer")).rejects.toThrow(
      /git reset --soft is not possible.*git update-ref -d HEAD/,
    );
  });


  it("a role whose api key variable is unset stops the run before any agent is called", async () => {
    await config();
    const cfg = join(root, ".pairloop", "config.yaml");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("implementer: { agent: codex }", "implementer: { agent: cursor-agent, auth: api_key, api_key_env: PAIRLOOP_TEST_NO_SUCH_KEY }"));
    await commitSetup();
    let called = 0;
    const counting = { planner: { name: "c", run: async () => (called++, { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 0 }) } } as unknown as Record<RoleName, Agent | null>;
    await expect(runLoop(root, "x", { agents: counting })).rejects.toThrow("roles.implementer: auth api_key needs the variable PAIRLOOP_TEST_NO_SUCH_KEY, which is not set");
    expect(called).toBe(0);
  });
});
