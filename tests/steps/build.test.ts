import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import { configSchema } from "../../src/config/schema.js";
import { runBuild, runEscalation, runFix } from "../../src/steps/build.js";
import type { Plan, StepContext } from "../../src/steps/plan.js";
import { renderRound, type Finding, type Review } from "../../src/steps/review.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

const plan: Plan = { goal: "g", files: ["src/a.ts"], steps: ["s"], checks: [], difficulty: "easy", raw: "## Goal\nPLAN-RAW\n" };
const f = (id: string, severity: Finding["severity"], where: string): Finding => ({
  id, severity, title: `T-${id}`, where, problem: `P-${id}`, why: "w", fix: "x",
});
const review: Review = {
  verdict: "fix", summary: "s", prompt_issues: [], plan_issues: [], previous: [],
  findings: [
    f("R1.1", "must_fix", "src/b.ts:12 fn()"),
    f("R1.2", "should_fix", "lib\\c.ts fn"),
    f("R1.3", "optional", "src/opt.ts:1"),
    f("R1.4", "must_fix", "/etc/passwd:1"),
    f("R1.5", "should_fix", "../out.ts:1"),
  ],
};

/** Records each task and the prompt file's text, then delegates to a FakeAgent. */
class Recorder implements Agent {
  readonly name = "rec";
  tasks: AgentTask[] = [];
  prompts: string[] = [];
  private inner = new FakeAgent([{}]);
  async run(task: AgentTask) {
    this.tasks.push(task);
    this.prompts.push(await readFile(task.promptFile, "utf8"));
    return this.inner.run(task);
  }
}

function ctx(impl: Agent | null, esc: Agent | null = null): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: configSchema.parse({
      version: 1,
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
    }),
    status: { prompt: "USER-PROMPT" } as StepContext["status"],
    agents: { planner: null, implementer: impl, reviewer: null, escalation: esc },
    log: () => {},
  };
}

describe("build", () => {
  it("build: prompt contains plan and allowedPaths from files", async () => {
    const a = new Recorder();
    const res = await runBuild(ctx(a), plan);
    expect(res.ok).toBe(true);
    expect(a.prompts[0]).toContain("USER-PROMPT");
    expect(a.prompts[0]).toContain("PLAN-RAW");
    expect(a.prompts[0]).toContain("Change only what the plan asks.");
    expect(a.prompts[0]).toMatch(/Do not commit, push, or run git commands that change history\.\n$/);
    expect(a.tasks[0]).toMatchObject({ role: "implementer", mode: "edit", allowedPaths: ["src/a.ts"] });
    expect(await readFile(join(runDir, "build-prompt.md"), "utf8")).toBe(a.prompts[0]);
    const log = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(log).toMatchObject({ role: "implementer", agent: "rec", step: "build", exit: 0 });
  });

  it("build: the log entry carries tokens, list price, cash and where the price came from", async () => {
    const a = new FakeAgent([{ costUsd: 0.25, usage: { input: 10, cacheWrite: 0, cacheRead: 100, output: 5 } }]);
    await runBuild(ctx(a), plan);
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(entry).toMatchObject({ tokens: { input: 10, cache_write: 0, cache_read: 100, output: 5 }, cost_usd: 0.25, cash_usd: 0, priced: "tool" });
  });

  it("fix: optional findings not sent", async () => {
    const a = new Recorder();
    await runFix(ctx(a), plan, review, 2);
    const p = a.prompts[0]!;
    expect(p).toContain("T-R1.1");
    expect(p).toContain("P-R1.2");
    expect(p).not.toContain("R1.3");
    expect(p).not.toContain("src/opt.ts");
    expect(p).toContain("PLAN-RAW");
    // the fix sees what the user asked for, as build and escalation do; nobody reads a per-finding tally
    expect(p).toContain("## User prompt\n\nUSER-PROMPT");
    expect(p).not.toContain("fixed|not fixed");
    expect(await readFile(join(runDir, "fix-prompt-2.md"), "utf8")).toBe(p);
    expect(JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim()).step).toBe("fix");
  });

  it("fix: allowedPaths include finding paths", async () => {
    const a = new Recorder();
    await runFix(ctx(a), plan, review, 1);
    expect(a.tasks[0]!.allowedPaths).toEqual(["src/a.ts", "src/b.ts", "lib/c.ts"]);
  });

  it("escalation: prompt includes diff and findings", async () => {
    const e = new Recorder();
    await writeFile(join(runDir, "round-1.md"), "# Review round 1\nROUND-ONE\n");
    await writeFile(join(runDir, "round-2.md"), "# Review round 2\nROUND-TWO\n");
    const res = await runEscalation(ctx(null, e), plan, review, "+DIFF-LINE\n");
    expect(res.ok).toBe(true);
    const p = e.prompts[0]!;
    expect(p).toContain("+DIFF-LINE");
    expect(p).toContain("ROUND-TWO");
    expect(p).not.toContain("ROUND-ONE");
    expect(p).toContain("Finish the task; the implementer could not.");
    expect(p).toContain("Do not commit, push, or run git commands that change history.");
    expect(e.tasks[0]).toMatchObject({ role: "escalation", mode: "edit" });
    expect(await readFile(join(runDir, "escalate-prompt.md"), "utf8")).toBe(p);
    expect(JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim()).step).toBe("escalate");
  });

  it("fix and escalation: the reviewer's notes for the person never reach the implementer", async () => {
    const noted: Review = { ...review, notes: [{ title: "NOTE-TITLE", detail: "NOTE-DETAIL" }] };
    const a = new Recorder();
    await runFix(ctx(a), plan, noted, 1);
    expect(a.prompts[0]).not.toMatch(/NOTE-TITLE|NOTE-DETAIL|Notes for you/);
    const e = new Recorder();
    await writeFile(join(runDir, "round-1.md"), renderRound(noted, 1));
    await runEscalation(ctx(null, e), plan, noted, "d");
    expect(e.prompts[0]).toContain("## Latest review\n\n# Review round 1");
    expect(e.prompts[0]).not.toMatch(/NOTE-TITLE|NOTE-DETAIL|Notes for you/);
  });

  it("escalation: no agent fails, null review is allowed", async () => {
    const none = await runEscalation(ctx(null), plan, null, "d");
    expect(none).toMatchObject({ ok: false, error: "no escalation agent" });
    const e = new Recorder();
    await runEscalation(ctx(null, e), plan, null, "d");
    expect(e.prompts[0]).toContain("no review yet");
  });
});

describe("build with a helper", () => {
  const helper = { endpoint: "http://localhost:11434/v1", model: "qwen", api_key_env: "HELPER_TEST_KEY" };
  const withHelper = (agent: string, a: Agent | null, esc: Agent | null = null): StepContext => ({
    ...ctx(a, esc),
    config: configSchema.parse({
      version: 1,
      roles: {
        planner: { agent: "claude-code" },
        implementer: { agent, helper },
        reviewer: { agent: "claude-code" },
        escalation: { agent, helper },
      },
    }),
  });

  /** Reads the mcp file and helper.json while the agent runs. */
  class Peek implements Agent {
    readonly name = "peek";
    task?: AgentTask;
    mcp?: string;
    helperJson?: string;
    async run(task: AgentTask) {
      this.task = task;
      if (task.mcpConfigPath) this.mcp = await readFile(task.mcpConfigPath, "utf8");
      this.helperJson = await readFile(join(runDir, "helper.json"), "utf8").catch(() => undefined);
      return new FakeAgent([{}]).run(task);
    }
  }

  it("build: claude-code with helper gets --mcp-config pointing inside runDir, and the file is gone after the step", async () => {
    process.env.HELPER_TEST_KEY = "sk-secret-value-123456";
    try {
      const p = new Peek();
      await runBuild(withHelper("claude-code", p), plan);
      expect(p.task!.mcpConfigPath).toBe(join(runDir, "mcp-build.json"));
      const mcp = JSON.parse(p.mcp!);
      const server = mcp.mcpServers["pairloop-helper"];
      expect(server.command).toBe(process.execPath);
      expect(server.args.slice(1)).toEqual(["helper", "--run-dir", runDir]);
      expect(server.args[0]).toMatch(/cli\.js$/);
      expect(server.env).toEqual({ HELPER_TEST_KEY: "${HELPER_TEST_KEY}" });
      expect(JSON.parse(p.helperJson!)).toMatchObject({ root: repo.root, step: "build", ...helper });
      await expect(readFile(join(runDir, "mcp-build.json"), "utf8")).rejects.toThrow();
      // the key's value is in no file of the run folder
      for (const name of await readdir(runDir)) {
        expect(await readFile(join(runDir, name), "utf8"), name).not.toContain("sk-secret-value-123456");
      }
      expect(p.mcp).not.toContain("sk-secret-value-123456");
    } finally {
      delete process.env.HELPER_TEST_KEY;
    }
  });

  it("build: the helper file names the calling step on fix and escalation", async () => {
    const p = new Peek();
    await runFix(withHelper("claude-code", p), plan, review, 1);
    expect(JSON.parse(p.helperJson!).step).toBe("fix");
    const e = new Peek();
    await runEscalation(withHelper("claude-code", null, e), plan, null, "d");
    expect(JSON.parse(e.helperJson!).step).toBe("escalate");
    expect(e.task!.mcpConfigPath).toBe(join(runDir, "mcp-escalate.json"));
  });

  it("build: the mcp file is removed when the agent throws", async () => {
    const boom: Agent = { name: "boom", run: async () => { throw new Error("x"); } };
    await expect(runBuild(withHelper("claude-code", boom), plan)).rejects.toThrow("x");
    await expect(readFile(join(runDir, "mcp-build.json"), "utf8")).rejects.toThrow();
  });

  it("build: rules mention the helper tools only when a helper is set", async () => {
    const withIt = new Peek();
    await runBuild(withHelper("claude-code", withIt), plan);
    expect(withIt.task!.systemText).toContain("Use the pairloop-helper tools for searching and reading files; write the code yourself.");
    const without = new Recorder();
    await runBuild(ctx(without), plan);
    expect(without.tasks[0]!.systemText).not.toContain("pairloop-helper");
    expect(without.tasks[0]!.mcpConfigPath).toBeUndefined();
  });

  it("build: an agent that can't take MCP config gets no helper files and no rule", async () => {
    const p = new Peek();
    await runBuild(withHelper("cursor-agent", p), plan);
    expect(p.task!.mcpConfigPath).toBeUndefined();
    expect(p.task!.systemText).not.toContain("pairloop-helper");
    expect(p.helperJson).toBeUndefined();
  });
});

describe("chained fix", () => {
  /** An implementer with sessions whose own session is s-1, recording each task and prompt. */
  function chained(script: ConstructorParameters<typeof FakeAgent>[0]) {
    const fake = new FakeAgent(script, { sessions: true });
    const tasks: AgentTask[] = [];
    const prompts: string[] = [];
    const logs: string[] = [];
    const agent: Agent = {
      name: "rec",
      ...(fake.sessions ? { sessions: fake.sessions } : {}),
      run: async (t) => {
        tasks.push(t);
        prompts.push(await readFile(t.promptFile, "utf8"));
        return fake.run(t);
      },
    };
    const c = ctx(agent);
    c.config = configSchema.parse({
      version: 1,
      sessions: "chain",
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "claude-code" }, reviewer: { agent: "claude-code" } },
    });
    c.status = { prompt: "USER-PROMPT", sessions: { implementer: "s-1" } } as StepContext["status"];
    c.log = (m) => logs.push(m);
    return { c, tasks, prompts, logs };
  }

  it("a resumed fix prompt leaves out the user prompt and plan", async () => {
    const { c, tasks, prompts } = chained([{}]);
    await runFix(c, plan, review, 1);
    const prompt = prompts[0]!;
    expect(tasks[0]!.session).toEqual({ id: "s-1", resume: true });
    expect(prompt.startsWith("You are the implementer, continuing in the same session. The reviewer found problems in your change. Fix the findings below.\n\n# Review round 1")).toBe(true);
    expect(prompt).not.toContain("## Plan");
    expect(prompt).not.toContain("## User prompt");
    expect(prompt).not.toContain("USER-PROMPT");
    expect(prompt).toContain("## Must fix");
    expect(prompt).toContain("T-R1.1");
    expect(prompt).toContain("## Should fix");
    expect(prompt).toMatch(/Fix each finding and change nothing else\.\n\nDo not commit, push, or run git commands that change history\.\n$/);
    expect(tasks[0]!.allowedPaths).toEqual(["src/a.ts", "src/b.ts", "lib/c.ts"]);
  });

  it("a fix that starts a new session still gets the user prompt and plan", async () => {
    const { c, tasks, prompts } = chained([{}]);
    delete c.status.sessions;
    await runFix(c, plan, review, 1);
    expect(tasks[0]!.session).toEqual({ id: "fake-1", resume: false });
    expect(prompts[0]).toContain("## User prompt\n\nUSER-PROMPT");
    expect(prompts[0]).toContain("## Plan\n\n## Goal\nPLAN-RAW");
  });

  it("a resumed fix whose session was gone runs once more with the full prompt in the new session", async () => {
    const { c, tasks, prompts, logs } = chained([{ session: { id: "s-9", resumed: false, fellBack: true } }, {}]);
    const res = await runFix(c, plan, review, 1);
    expect(res.ok).toBe(true);
    expect(tasks.map((t) => t.session)).toEqual([{ id: "s-1", resume: true }, { id: "s-9", resume: true }]);
    expect(prompts[0]).not.toContain("## Plan");
    expect(prompts[1]).toContain("## User prompt\n\nUSER-PROMPT");
    expect(prompts[1]).toContain("## Plan");
    expect(await readFile(join(runDir, "fix-prompt-1.md"), "utf8")).toBe(prompts[1]);
    expect(logs).toContain("[fix] the new session has none of the earlier work; running the fix again with the full prompt");
    const entries = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(entries.map((e) => [e.session, e.note])).toEqual([["fell_back", undefined], ["resumed", "ran again with the full prompt"]]);
    expect(c.status.sessions?.implementer).toBe("s-9");
  });
});
