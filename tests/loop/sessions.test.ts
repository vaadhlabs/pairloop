import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import type { RoleName } from "../../src/config/schema.js";
import { restoreRun } from "../../src/commands/restore.js";
import { resumeLoop, runLoop } from "../../src/loop/orchestrator.js";
import type { LogEntry } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;
const PLAN = (difficulty = "easy") =>
  `## Goal\nMake the tests pass.\n\n## Files\n- \`score.txt\`\n\n## Steps\n1. Write score.txt\n\n## Acceptance checks\n- \`node check.mjs\`\n\n## Difficulty\n${difficulty}\n`;
const must = (id: string, title: string) => ({ id, severity: "must_fix", title, where: "score.txt:1", problem: "p", why: "w", fix: "f", check: "node check.mjs" });
const review = (verdict: string, findings: unknown[] = [], extra: Record<string, unknown> = {}): FakeStep => ({
  output: JSON.stringify({ verdict, summary: `reviewer said ${verdict}`, findings, ...extra }),
});
const score = (passed: number, failed: number): FakeStep => ({ write: { "score.txt": `${passed} ${failed}\n` } });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let logs: string[];
let seen: Array<{ role: RoleName; session: AgentTask["session"]; cwd: string }>;
const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout.trim();

async function config(extra: string[] = []): Promise<void> {
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: claude-code }",
      "  reviewer: { agent: claude-code }",
      "  escalation: { agent: codex }",
      "loop: { max_fix_rounds: 2, difficulty_gate: true, verify_findings: true }",
      'tests: { command: "node check.mjs", timeout_s: 30, baseline: false }',
      'verify: { allow: ["node check.mjs"] }',
      ...extra,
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
  seen = [];
  await config(["sessions: chain"]);
});

afterEach(async () => {
  await repo.cleanup();
});

/** A scripted agent that records the session each call was given; `sessions: false` is one that can't chain (an endpoint). */
function agent(script: FakeStep[], o: { sessions?: boolean } = {}): Agent {
  const fake = new FakeAgent(script, { sessions: o.sessions ?? true });
  return {
    name: "fake",
    ...(fake.sessions ? { sessions: fake.sessions } : {}),
    run: async (task) => {
      seen.push({ role: task.role, session: task.session, cwd: task.cwd });
      return fake.run(task);
    },
  };
}

type Script = Partial<Record<RoleName, FakeStep[] | Agent>>;
const agents = (s: Script): Record<RoleName, Agent | null> => {
  const pick = (r: RoleName) => {
    const v = s[r];
    return v === undefined ? agent([]) : Array.isArray(v) ? agent(v) : v;
  };
  return { planner: pick("planner"), implementer: pick("implementer"), reviewer: pick("reviewer"), escalation: pick("escalation") };
};
const run = (s: Script, worktree?: boolean) => runLoop(root, "make the tests pass", { agents: agents(s), log: (m) => logs.push(m), ...(worktree ? { worktree } : {}) });
const resume = (id: string, s: Script) => resumeLoop(root, id, { agents: agents(s), log: (m) => logs.push(m) });
const sessionsOf = (role: RoleName) => seen.filter((x) => x.role === role).map((x) => x.session);
const runDir = (id: string) => join(root, ".pairloop", "runs", id);
const savedStatus = async (id: string) => JSON.parse(await readFile(join(runDir(id), "status.json"), "utf8")) as Record<string, unknown>;
async function entries(id: string): Promise<LogEntry[]> {
  return (await readFile(join(runDir(id), "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l) as LogEntry);
}

const fixRound: Script = {
  planner: [{ output: PLAN() }],
  implementer: [score(2, 1), score(3, 0)],
  reviewer: [review("fix", [must("R1.1", "one test fails")]), review("accept")],
};

describe("sessions", () => {
  it("with sessions: fresh nothing changes", async () => {
    await config();
    const r = await run(fixRound);
    expect(r.exitCode).toBe(0);
    expect(seen.length).toBe(5);
    expect(seen.every((x) => x.session === undefined)).toBe(true);
    expect(r.status.sessions).toBeUndefined();
    expect(await savedStatus(r.runId)).not.toHaveProperty("sessions");
    expect((await entries(r.runId)).some((e) => "session" in e)).toBe(false);
    expect(logs.join("\n")).not.toMatch(/session/);
  });

  it("with sessions: chain the reviewer resumes its round-1 session in round 2", async () => {
    const r = await run(fixRound);
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }]);
    expect(sessionsOf("implementer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }]);
    expect(sessionsOf("planner")).toEqual([{ id: "fake-1", resume: false }]);
    expect(r.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-1", reviewer: "fake-1" });
    expect((await savedStatus(r.runId)).sessions).toEqual({ planner: "fake-1", implementer: "fake-1", reviewer: "fake-1" });
    const calls = (await entries(r.runId)).filter((e) => ["planner", "implementer", "reviewer"].includes(e.role)).map((e) => [e.step, e.session]);
    expect(calls).toEqual([["plan", "new"], ["build", "new"], ["review", "new"], ["fix", "resumed"], ["review", "resumed"]]);
    expect(logs).toContain("[build] new session");
    expect(logs).toContain("[fix] resumed session");
    expect(logs).toContain("[review] resumed session");
  });

  it("a resume whose session was gone says so and keeps the new session", async () => {
    const r = await run({ ...fixRound, reviewer: [review("fix", [must("R1.1", "one test fails")]), { ...review("accept"), session: { id: "fake-7", resumed: false, fellBack: true } }] });
    expect(r.exitCode).toBe(0);
    expect(logs).toContain("[review] the old session was gone; started a new one");
    expect((await entries(r.runId)).filter((e) => e.role === "reviewer").map((e) => e.session)).toEqual(["new", "fell_back"]);
    expect(r.status.sessions?.reviewer).toBe("fake-7");
  });

  it("escalation never resumes a session", async () => {
    const r = await run({ planner: [{ output: PLAN("hard") }], escalation: [score(3, 0)], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("escalation")).toEqual([undefined]);
    expect(r.status.sessions).toEqual({ planner: "fake-1", reviewer: "fake-1" });
    expect((await entries(r.runId)).find((e) => e.role === "escalation")).not.toHaveProperty("session");
  });

  it("a replan drops the implementer and reviewer sessions but keeps the planner's", async () => {
    const r = await run({
      planner: [{ output: PLAN() }, { output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      reviewer: [review("replan", [], { plan_issues: ["plan misses the edge case"] }), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("planner")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }]);
    expect(sessionsOf("implementer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-2", resume: false }]);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-2", resume: false }]);
    expect(r.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-2", reviewer: "fake-2" });
  });

  it("resume after a crash reuses stored sessions unless files were restored", async () => {
    // the fix fails without touching a file: nothing is restored, so both sessions carry on
    const kept = await run({ ...fixRound, implementer: [score(2, 1), { exitCode: 1 }] });
    expect(kept.status).toMatchObject({ state: "error", step: "fix" });
    expect(kept.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-1", reviewer: "fake-1" });
    seen = [];
    const again = await resume(kept.runId, { implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(again.exitCode).toBe(0);
    expect(sessionsOf("implementer")).toEqual([{ id: "fake-1", resume: true }]);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: true }]);

    // the fix fails halfway through: resume puts the files back, so the implementer and reviewer start over
    await git("checkout", "--", ".");
    await git("clean", "-fdq", "-e", ".pairloop");
    seen = [];
    const torn = await run({ ...fixRound, implementer: [score(2, 1), { write: { "half.txt": "x" }, exitCode: 1 }] });
    expect(torn.status).toMatchObject({ state: "error", step: "fix" });
    seen = [];
    const fresh = await resume(torn.runId, { implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(fresh.exitCode).toBe(0);
    expect(logs.join("\n")).toContain("Retrying fix.");
    expect(sessionsOf("implementer")).toEqual([{ id: "fake-1", resume: false }]);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }]);
    expect(fresh.status.sessions?.planner).toBe("fake-1");
  });

  it("restore drops the implementer and reviewer sessions of that run", async () => {
    const r = await run(fixRound);
    const done = await restoreRun(root, r.runId, "start");
    expect(done.ok).toBe(true);
    expect((await savedStatus(r.runId)).sessions).toEqual({ planner: "fake-1" });
  });

  it("a read-only role that wrote files loses its session when the guard puts them back", async () => {
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [{ ...review("accept"), write: { "sneaky.txt": "x" } }] });
    expect(r.status).toMatchObject({ state: "stopped", step: "review", reason: "reviewer changed files in a read-only step" });
    expect(r.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-1" });
    expect((await savedStatus(r.runId)).sessions).toEqual({ planner: "fake-1", implementer: "fake-1" });
    seen = [];
    const again = await resume(r.runId, { reviewer: [review("accept")] });
    expect(again.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }]);
  });

  it("a planner that wrote files loses its session too", async () => {
    const r = await run({ planner: [{ output: PLAN(), write: { "sneaky.txt": "x" } }] });
    expect(r.status).toMatchObject({ state: "stopped", step: "plan", reason: "planner changed files in a read-only step" });
    expect(r.status.sessions).toBeUndefined();
    expect(await savedStatus(r.runId)).not.toHaveProperty("sessions");
  });

  it("in a worktree run every call of a session runs in the folder that started it, across steps and a resume", async () => {
    const first = await run({ ...fixRound, implementer: [score(2, 1), { exitCode: 1 }] }, true);
    expect(first.status).toMatchObject({ state: "error", step: "fix" });
    const tree = first.status.worktree!;
    expect(tree).toContain(join(".pairloop", "worktrees"));
    const again = await resume(first.runId, { implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(again.exitCode).toBe(0);
    const withSession = seen.filter((x) => x.session);
    expect(withSession.filter((x) => x.session!.resume).map((x) => x.role).sort()).toEqual(["implementer", "implementer", "reviewer"]);
    for (const role of ["planner", "implementer", "reviewer"] as const) {
      const calls = withSession.filter((x) => x.role === role);
      const started = calls.find((x) => !x.session!.resume)!;
      for (const c of calls) expect(c.cwd).toBe(started.cwd);
    }
    expect(new Set(withSession.map((x) => x.cwd))).toEqual(new Set([tree]));
  });

  it("an endpoint reviewer runs fresh under sessions: chain", async () => {
    const r = await run({ ...fixRound, reviewer: agent([review("fix", [must("R1.1", "one test fails")]), review("accept")], { sessions: false }) });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([undefined, undefined]);
    expect(r.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-1" });
  });
});
