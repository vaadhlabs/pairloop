import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { templateAgent } from "../../src/agents/command.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import { resolveAgent } from "../../src/agents/registry.js";
import { ConfigError } from "../../src/config/load.js";
import { configSchema, type Config } from "../../src/config/schema.js";
import { PlanError, parsePlan, prepareOutput, runPlanner, type StepContext } from "../../src/steps/plan.js";
import { makeRepo } from "../helpers/repo.js";

const GOOD = `## Goal
Add a thing.

## Files
- \`src/a.ts\`
- \`src\\b.ts\` and \`src/a.ts\`

## Steps
1. Do one
- Do two

## Acceptance checks
- \`npm test\`

## Difficulty
Medium
`;
const NO_DIFF = GOOD.replace(/## Difficulty[\s\S]*/, "");

const cfg = (roles: Record<string, unknown>, extra: Record<string, unknown> = {}): Config =>
  configSchema.parse({
    version: 1,
    roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" }, ...roles },
    ...extra,
  });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

function ctx(agent: Agent, logs: string[] = []): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: cfg({}),
    status: { prompt: "make it so" } as StepContext["status"],
    agents: { planner: agent, implementer: null, reviewer: null, escalation: null },
    log: (m) => logs.push(m),
  };
}

describe("plan with a helper", () => {
  const helper = { endpoint: "http://localhost:11434/v1", model: "qwen" };
  const withHelper = (agent: string): StepContext => ({
    ...ctx(new FakeAgent([])),
    config: cfg({ planner: { agent, helper } }),
  });

  it("the planner gets the helper's MCP config and rule, and the file is gone afterwards", async () => {
    let task: AgentTask | undefined;
    let mcp: string | undefined;
    let helperJson: string | undefined;
    const fake = new FakeAgent([{ output: GOOD }]);
    const agent: Agent = {
      name: "peek",
      run: async (t) => {
        task = t;
        if (t.mcpConfigPath) mcp = await readFile(t.mcpConfigPath, "utf8");
        helperJson = await readFile(join(runDir, "helper.json"), "utf8").catch(() => undefined);
        return fake.run(t);
      },
    };
    await runPlanner({ ...withHelper("claude-code"), agents: { planner: agent, implementer: null, reviewer: null, escalation: null } });
    expect(task!.mode).toBe("read_only");
    expect(task!.mcpConfigPath).toBe(join(runDir, "mcp-plan.json"));
    expect(task!.systemText.endsWith("Use the pairloop-helper tools for searching and reading files.")).toBe(true);
    expect(JSON.parse(mcp!).mcpServers["pairloop-helper"].args.slice(1)).toEqual(["helper", "--run-dir", runDir]);
    expect(JSON.parse(helperJson!)).toMatchObject({ step: "plan", ...helper });
    await expect(readFile(join(runDir, "mcp-plan.json"), "utf8")).rejects.toThrow();
  });

  it("a planner on a tool that can't take a helper runs without one", async () => {
    const fake = new FakeAgent([{ output: GOOD }]);
    const tasks: AgentTask[] = [];
    const agent: Agent = { name: "rec", run: async (t) => (tasks.push(t), fake.run(t)) };
    await runPlanner({ ...withHelper("cursor-agent"), agents: { planner: agent, implementer: null, reviewer: null, escalation: null } });
    expect(tasks[0]!.mcpConfigPath).toBeUndefined();
    expect(tasks[0]!.systemText).not.toContain("pairloop-helper");
  });
});

describe("plan", () => {
  it("plan: the log entry carries tokens, list price, cash and where the price came from", async () => {
    await runPlanner(ctx(new FakeAgent([{ output: GOOD, costUsd: 0.25, usage: { input: 10, cacheWrite: 0, cacheRead: 100, output: 5 } }])));
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(entry).toMatchObject({ tokens: { input: 10, cache_write: 0, cache_read: 100, output: 5 }, cost_usd: 0.25, cash_usd: 0, priced: "tool" });
  });

  it("plan: the format and the answer line come first, then the user prompt, then feedback", async () => {
    await runPlanner(ctx(new FakeAgent([{ output: GOOD }])), { feedback: "FEEDBACK-TEXT" });
    const text = await readFile(join(runDir, "plan-prompt.md"), "utf8");
    const at = (x: string) => text.indexOf(x);
    expect(text.startsWith("Write the plan as markdown with exactly these headings:")).toBe(true);
    expect(at("Reply with the plan as your final answer.")).toBeLessThan(at("make it so"));
    expect(at("make it so")).toBeLessThan(at("Feedback on the previous plan:\nFEEDBACK-TEXT"));
  });

  it("plan: parses all sections", async () => {
    const p = await runPlanner(ctx(new FakeAgent([{ output: GOOD }])));
    expect(p.goal).toBe("Add a thing.");
    expect(p.steps).toEqual(["Do one", "Do two"]);
    expect(p.difficulty).toBe("medium");
    expect(p.raw).toBe(GOOD);
    const log = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n");
    expect(log).toHaveLength(1);
    expect(JSON.parse(log[0]!)).toMatchObject({ role: "planner", agent: "fake", step: "plan", exit: 0 });
  });

  it("plan: files and checks extracted from backticks", () => {
    const p = parsePlan(GOOD);
    expect(p.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(p.checks).toEqual(["npm test"]);
    expect(parsePlan(GOOD.replace(/## Files[\s\S]*?## Steps/, "## Steps")).files).toEqual([]);
  });

  it("plan: only the first span of a list item counts, and unsafe file paths are dropped", () => {
    const md = GOOD.replace(/## Files[\s\S]*?## Steps/, `## Files
- \`src/a.ts\` (then run \`npm test\`)
- \`*\`
- \`../x\`
- \`/etc/passwd\`
- \`C:\\x\`
- \`\\etc\\passwd\`
- \`\\\\server\\share\`
- \`~/.ssh/config\`
- \`.\`
- \`src/*.ts\`
- \`src/b.ts\`
Notes with \`stray.ts\` outside a list.

## Steps`).replace("- `npm test`", "- `npm test` passes (see `tests/`)\n- `npm run lint`");
    const p = parsePlan(md);
    expect(p.files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(p.checks).toEqual(["npm test", "npm run lint"]);
  });

  it("plan: missing difficulty retries once with error text in prompt", async () => {
    const agent = new FakeAgent([{ output: NO_DIFF }, { output: GOOD }]);
    const p = await runPlanner(ctx(agent));
    expect(p.difficulty).toBe("medium");
    expect(await readFile(join(runDir, "plan-prompt.md"), "utf8")).toContain("missing ## Difficulty");
  });

  it("plan: a heading run onto the end of the agent's opening remark still counts", () => {
    // cursor-agent joins its messages with nothing between them
    const p = parsePlan(`I'll read the tests first so the plan fits.${GOOD.trimStart()}`);
    expect(p.goal).toBe(parsePlan(GOOD).goal);
    expect(p.difficulty).toBe("medium");
    expect(p.raw).toContain("so the plan fits.\n\n## Goal\n");
    // a heading that is only mentioned in a sentence is not one
    expect(() => parsePlan(NO_DIFF + "\nThis leaves out ## Difficulty\neasy\n")).toThrow(/missing ## Difficulty/);
  });

  it("plan: what differs from the prompt is read as a list, and none or no heading means nothing", () => {
    const withList = (body: string) => parsePlan(GOOD.replace("## Difficulty", `## Differs from the prompt\n${body}\n\n## Difficulty`)).differs;
    expect(withList("- The prompt wants the role in the template. There is none here, so it goes in the stack.\n- No migration: nothing to move.")).toEqual([
      "The prompt wants the role in the template. There is none here, so it goes in the stack.",
      "No migration: nothing to move.",
    ]);
    for (const none of ["none", "None.", "- none", "- None.", '- "none"', ""]) expect(withList(none), none).toEqual([]);
    expect(withList("- None of the tests cover this yet, as the prompt asks.")).toHaveLength(1);
    expect(parsePlan(GOOD).differs).toEqual([]);
  });

  it("plan: a rejected plan is kept next to the one that replaced it", async () => {
    const agent = new FakeAgent([{ output: `FIRST-TRY\n${NO_DIFF}` }, { output: GOOD }]);
    await runPlanner(ctx(agent));
    const kept = await readFile(join(runDir, "plan-1-rejected.txt"), "utf8");
    expect(kept).toContain("missing ## Difficulty");
    expect(kept).toContain("## answer\n\nFIRST-TRY");
  });

  it("plan: two bad plans throw PlanError", async () => {
    const agent = new FakeAgent([{ output: NO_DIFF }, { output: NO_DIFF }]);
    await expect(runPlanner(ctx(agent))).rejects.toBeInstanceOf(PlanError);
  });

  it("plan: agent failure throws without retry", async () => {
    const agent = new FakeAgent([{ exitCode: 2 }, { output: GOOD }]);
    await expect(runPlanner(ctx(agent))).rejects.toThrow(/exited with code 2/);
  });

  it("plan: unknown difficulty and empty goal are errors", () => {
    expect(() => parsePlan(GOOD.replace("Medium", "tricky"))).toThrow(PlanError);
    expect(() => parsePlan(GOOD.replace("Add a thing.", ""))).toThrow(/## Goal/);
  });

  it("plan: a stale plan.md is removed before the agent runs", async () => {
    await writeFile(join(runDir, "plan.md"), GOOD);
    const agent = new FakeAgent([{ exitCode: 0 }]);
    // the stale file is not read: the empty first answer is retried, and the retry finds the script exhausted
    await expect(runPlanner(ctx(agent))).rejects.toThrow(/planner failed: fake agent script exhausted/);
    await prepareOutput(join(runDir, "nope.md"));
  });

  it("plan: rules warning is logged", async () => {
    await mkdir(join(repo.root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(repo.root, ".pairloop", "rules", "shared.md"), "x".repeat(8000));
    const logs: string[] = [];
    await runPlanner(ctx(new FakeAgent([{ output: GOOD }]), logs));
    expect(logs[0]).toMatch(/rules.max_tokens/);
  });
});

describe("registry", () => {
  it("registry: escalation none gives null", () => {
    expect(resolveAgent(cfg({ escalation: "none" }), "escalation")).toBeNull();
  });

  it("registry: endpoint on claude-code throws", () => {
    const c = cfg({ planner: { agent: "claude-code", endpoint: "http://x/v1", model: "m" } });
    expect(() => resolveAgent(c, "planner")).toThrow(ConfigError);
    expect(() => resolveAgent(c, "planner")).toThrow(/planner/);
  });

  it("registry: preset, template, endpoint and aider endpoint resolve", () => {
    const c = cfg(
      {
        implementer: { agent: "mine" },
        reviewer: { endpoint: "http://x/v1", model: "m" },
        escalation: { agent: "aider", endpoint: "http://x/v1" },
      },
      { agents: { mine: { read_only: ["mytool"], edit: ["mytool", "-e"] } } },
    );
    expect(resolveAgent(c, "planner")?.name).toBe("claude-code");
    expect(resolveAgent(c, "implementer")?.name).toBe("mine");
    expect(resolveAgent(c, "reviewer")?.name).toBe("endpoint");
    expect(resolveAgent(c, "escalation")?.name).toBe("aider");
  });

  it("plan: the prompt asks for the plan as the reply unless the agent can write the output file", async () => {
    await runPlanner(ctx(new FakeAgent([{ output: GOOD }])));
    const said = await readFile(join(runDir, "plan-prompt.md"), "utf8");
    expect(said).toContain("Reply with the plan as your final answer.");
    expect(said).not.toContain("output file");

    const writer = templateAgent("w", { read_only: [process.execPath, "-e", "require('fs').writeFileSync(process.argv[1], process.argv[2])", "{output_file}", GOOD], edit: ["x"] }, { agent: "w", timeout_s: 60 });
    await runPlanner(ctx(writer));
    expect(await readFile(join(runDir, "plan-prompt.md"), "utf8")).toContain(`Write the plan to ${join(runDir, "plan.md")}.`);
  });
});
