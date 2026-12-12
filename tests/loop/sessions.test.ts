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

// `node check.mjs <n>` also fails while fewer than n tests pass: a check a reviewer can write that green tests don't settle
const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 || p < Number(process.argv[2] ?? 0) ? 1 : 0);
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
    const r = await run({
      ...fixRound,
      reviewer: [review("fix", [must("R1.1", "one test fails")]), { ...review("accept"), session: { id: "fake-7", resumed: false, fellBack: true } }, review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(logs).toContain("[review] the old session was gone; started a new one");
    // the new session saw only the short prompt, so the review is asked again there with the full one
    expect(logs).toContain("[review] the new session has none of the earlier reviews; asking again with the full prompt");
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }, { id: "fake-7", resume: true }]);
    expect((await entries(r.runId)).filter((e) => e.role === "reviewer").map((e) => e.session)).toEqual(["new", "fell_back", "resumed"]);
    expect(await readFile(join(runDir(r.runId), "review-prompt-2.md"), "utf8")).toContain("## Plan");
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

  it("with fresh_final and from_planner on but sessions: fresh, nothing changes", async () => {
    await config(["review: { fresh_final: true, from_planner: true }"]);
    const r = await run(fixRound);
    expect(r.exitCode).toBe(0);
    expect(seen.length).toBe(5);
    expect(seen.every((x) => x.session === undefined)).toBe(true);
    const fix = await readFile(join(runDir(r.runId), "fix-prompt-1.md"), "utf8");
    expect(fix.startsWith("You are the implementer. A reviewer found problems in your change.")).toBe(true);
    expect(fix).toContain("## Plan");
    expect(await readFile(join(runDir(r.runId), "review-prompt-2.md"), "utf8")).toContain("## Plan");
    expect(logs.join("\n")).not.toMatch(/fresh final|planner's session/);
  });

  it("chained calls get the short prompts: the fix without the plan, the review with what changed since its last one", async () => {
    const r = await run(fixRound);
    expect(r.exitCode).toBe(0);
    const dir = runDir(r.runId);
    const fix = await readFile(join(dir, "fix-prompt-1.md"), "utf8");
    expect(fix.startsWith("You are the implementer, continuing in the same session.")).toBe(true);
    expect(fix).not.toContain("## Plan");
    const prompt = await readFile(join(dir, "review-prompt-2.md"), "utf8");
    expect(prompt).toContain("## What changed since your last review");
    // since the build's snapshot, the tree round 1 reviewed: only the fix's change
    expect(prompt).toMatch(/-2 1\n\+3 0/);
    expect(prompt).not.toContain("+++ b/check.mjs");
    expect(prompt).toContain("Check the whole change for new problems, including ones the fixes introduced, not only your earlier findings.");
    expect(prompt).not.toContain("## Plan");
    expect(prompt).toContain(`The full diff since the start is in ${join(dir, "review-diff-2.diff")}; read it if you need it.`);
    expect(await readFile(join(dir, "review-diff-2.diff"), "utf8")).toContain("+3 0");
    // round 1 had no earlier review: the full prompt
    expect(await readFile(join(dir, "review-prompt-1.md"), "utf8")).toContain("## Plan");
  });

  it("fresh_final runs one fresh review after a chained accept and uses its verdict", async () => {
    await config(["sessions: chain", "review: { fresh_final: true }"]);
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(1, 2), score(3, 0), score(4, 0)],
      reviewer: [
        review("fix", [must("R1.1", "two tests fail")]),
        review("accept"),
        // another place than R1.1, or the run reads it as stuck on the same finding; its check fails on green tests
        review("fix", [{ ...must("R2.1", "one test still fails"), where: "check.mjs:1", check: "node check.mjs 4" }]),
        review("accept"),
        review("accept"),
      ],
    });
    expect(r.exitCode).toBe(0);
    // round 1 starts the session; round 2 resumes it and accepts, so a new one judges afresh and asks for a fix;
    // round 3 resumes that one, accepts, and is checked afresh once more
    expect(sessionsOf("reviewer")).toEqual([
      { id: "fake-1", resume: false },
      { id: "fake-1", resume: true },
      { id: "fake-2", resume: false },
      { id: "fake-2", resume: true },
      { id: "fake-3", resume: false },
    ]);
    expect(sessionsOf("implementer").length).toBe(3);
    expect(logs.filter((l) => l === "[review] fresh final review").length).toBe(2);
    expect(r.status.verdicts).toEqual(["fix", "fix", "accept"]);
    const dir = runDir(r.runId);
    const read = async (f: string) => JSON.parse(await readFile(join(dir, f), "utf8")) as { verdict: string };
    expect((await read("findings-2-chained.json")).verdict).toBe("accept");
    expect((await read("findings-2-final.json")).verdict).toBe("fix");
    expect((await read("findings-2.json")).verdict).toBe("fix");
    expect(await readFile(join(dir, "round-2.md"), "utf8")).toContain("one test still fails");
    expect(await readFile(join(dir, "fix-prompt-2.md"), "utf8")).toContain("one test still fails");
    expect(await readFile(join(dir, "review-prompt-2-final.md"), "utf8")).toContain("## Plan");
    expect((await entries(r.runId)).filter((e) => e.note === "fresh final review").length).toBe(2);
  });

  it("fresh_final judges the chained review after its checks: a must-fix whose check passes doesn't skip the fresh review", async () => {
    await config(["sessions: chain", "review: { fresh_final: true }"]);
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1), score(3, 0)],
      reviewer: [
        review("fix", [must("R1.1", "one test fails")]),
        // the chained reviewer re-raises the old finding; its check passes now, so verification lowers it
        review("fix", [{ ...must("R2.1", "one test still fails"), where: "check.mjs:1" }]),
        review("ask_human"),
      ],
    });
    expect(logs).toContain("[review] fresh final review");
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }, { id: "fake-2", resume: false }]);
    // the fresh review decides the run: it asked for a human, so the run stops instead of ending accepted
    expect(r.exitCode).not.toBe(0);
    expect(r.status.verdicts).toEqual(["fix", "ask_human"]);
    const dir = runDir(r.runId);
    const chained = JSON.parse(await readFile(join(dir, "findings-2-chained.json"), "utf8")) as { findings: Array<{ id: string; severity: string }> };
    expect(chained.findings.map((f) => [f.id, f.severity])).toEqual([["R2.1", "should_fix"]]);
    expect((JSON.parse(await readFile(join(dir, "findings-2.json"), "utf8")) as { verdict: string }).verdict).toBe("ask_human");
  });

  it("fresh_final doesn't pay for a fresh review of a chained accept that red tests overrule", async () => {
    await config(["sessions: chain", "review: { fresh_final: true }"]);
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(1, 2), score(2, 1), score(3, 0)],
      reviewer: [review("fix", [must("R1.1", "two tests fail")]), review("accept"), review("accept"), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    // round 2's accept is overruled by the failing test and goes to a fix; only round 3's green accept is checked afresh
    expect(logs.filter((l) => l === "[review] fresh final review").length).toBe(1);
    expect(sessionsOf("reviewer")).toEqual([
      { id: "fake-1", resume: false },
      { id: "fake-1", resume: true },
      { id: "fake-1", resume: true },
      { id: "fake-2", resume: false },
    ]);
  });

  it("fresh_final checks a chained final review after an escalation afresh too, and its verdict decides", async () => {
    await config(["sessions: chain", "review: { fresh_final: true }"]);
    const r = await run({
      planner: [{ output: PLAN() }],
      implementer: [score(2, 1)],
      escalation: [score(3, 0)],
      reviewer: [
        review("escalate"),
        review("accept"),
        review("fix", [{ ...must("R2.1", "one test still fails"), where: "check.mjs:1", check: "node check.mjs 4" }]),
      ],
    });
    expect(logs).toContain("[final review] fresh final review");
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }, { id: "fake-2", resume: false }]);
    expect(r.exitCode).not.toBe(0);
    expect(logs.join("\n")).toMatch(/final review still says fix/);
  });

  it("a format retry resumes the session the rejected answer came from", async () => {
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [{ output: "not json" }, review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }]);
    expect((await entries(r.runId)).filter((e) => e.role === "reviewer").map((e) => [e.session, e.note])).toEqual([
      ["new", undefined],
      ["resumed", "re-asked for findings in the right format"],
    ]);
  });

  it("fresh_final leaves a review that started a new session alone", async () => {
    await config(["sessions: chain", "review: { fresh_final: true }"]);
    const r = await run({ planner: [{ output: PLAN() }], implementer: [score(3, 0)], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }]);
    expect(logs).not.toContain("[review] fresh final review");
  });

  it("from_planner forks the planner's session for the first review", async () => {
    await config(["sessions: chain", "review: { from_planner: true }"]);
    const r = await run({
      ...fixRound,
      reviewer: [{ ...review("fix", [must("R1.1", "one test fails")]), session: { id: "fork-1", resumed: false } }, review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "", resume: false, forkFrom: "fake-1" }, { id: "fork-1", resume: true }]);
    expect(logs).toContain("[review] started from the planner's session");
    expect(r.status.sessions).toEqual({ planner: "fake-1", implementer: "fake-1", reviewer: "fork-1" });
  });

  it("from_planner whose planner session is gone reviews in a new session and forgets the planner's id", async () => {
    await config(["sessions: chain", "review: { from_planner: true }"]);
    const r = await run({
      ...fixRound,
      reviewer: [{ ...review("fix", [must("R1.1", "one test fails")]), session: { id: "fake-9", resumed: false, fellBack: true } }, review("accept")],
    });
    expect(r.exitCode).toBe(0);
    // round 2 carries on in the new session, not in a fork of the gone one
    expect(sessionsOf("reviewer")).toEqual([{ id: "", resume: false, forkFrom: "fake-1" }, { id: "fake-9", resume: true }]);
    expect(logs).toContain("[review] the planner's session was gone; started a new one");
    expect(logs).not.toContain("[review] started from the planner's session");
    expect(r.status.sessions?.planner).toBeUndefined();
    expect(r.status.sessions?.reviewer).toBe("fake-9");
    expect((await entries(r.runId)).find((e) => e.role === "reviewer")?.session).toBe("fell_back");
    expect(await readFile(join(runDir(r.runId), "review-prompt-1.md"), "utf8")).toContain("## Plan");
  });

  it("from_planner is ignored unless both the planner and the reviewer are claude-code", async () => {
    await config(["sessions: chain", "review: { from_planner: true }"]);
    const yaml = await readFile(join(root, ".pairloop", "config.yaml"), "utf8");
    await writeFile(join(root, ".pairloop", "config.yaml"), yaml.replace("reviewer: { agent: claude-code }", "reviewer: { agent: cursor-agent }"));
    const r = await run(fixRound);
    expect(r.exitCode).toBe(0);
    expect(sessionsOf("reviewer")).toEqual([{ id: "fake-1", resume: false }, { id: "fake-1", resume: true }]);
    expect(logs).not.toContain("[review] started from the planner's session");
  });
});
