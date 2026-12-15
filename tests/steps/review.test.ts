import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { configSchema } from "../../src/config/schema.js";
import type { Plan, StepContext } from "../../src/steps/plan.js";
import { MAX_NEED_FILES, ReviewError, parseNeedFiles, parseReview, renderRound, reviewRound, runReviewer, type Review } from "../../src/steps/review.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import type { TestResult } from "../../src/steps/tests.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

const finding = {
  id: "R1.1", severity: "must_fix", title: "Cap lets calls through", where: "src/a.ts:1 f()",
  problem: "p", why: "w", fix: "f", check: "npm test",
};
const review = (over: Record<string, unknown> = {}) => ({
  verdict: "fix", summary: "needs work", prompt_issues: [], plan_issues: [], findings: [finding], previous: [], ...over,
});
const plan: Plan = { goal: "g", files: [], steps: ["s"], checks: [], difficulty: "easy", raw: "## Goal\nPLAN-RAW\n" };
const tests: TestResult = { ran: true, exitCode: 0, passed: 3, failed: 0, timedOut: false, outputTail: "TAIL-TEXT" };

function ctx(agent: Agent): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: configSchema.parse({
      version: 1,
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
    }),
    status: { prompt: "USER-PROMPT" } as StepContext["status"],
    agents: { planner: null, implementer: null, reviewer: agent, escalation: null },
    log: () => {},
  };
}

describe("review with a helper", () => {
  const helper = { endpoint: "http://localhost:11434/v1", model: "qwen" };
  const accept = JSON.stringify(review({ verdict: "accept", findings: [] }));
  function withHelper(mode: "agent" | "single_call", difficulty: Plan["difficulty"] = "easy") {
    const fake = new FakeAgent([{ output: accept }]);
    const tasks: AgentTask[] = [];
    const agent: Agent = { name: "rec", canDisableTools: true, run: async (t) => (tasks.push(t), fake.run(t)) };
    const c = ctx(agent);
    c.config = configSchema.parse({
      version: 1,
      review: { mode },
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code", helper } },
    });
    return { c, tasks, plan: { ...plan, difficulty } };
  }

  it("the reviewer gets the helper's MCP config and rule", async () => {
    const { c, tasks, plan: p } = withHelper("agent");
    await runReviewer(c, 1, { plan: p, diff: "d", tests });
    expect(tasks[0]!.mode).toBe("read_only");
    expect(tasks[0]!.mcpConfigPath).toBe(join(runDir, "mcp-review.json"));
    expect(tasks[0]!.systemText.endsWith("Use the pairloop-helper tools for searching and reading files.")).toBe(true);
    await expect(readFile(join(runDir, "mcp-review.json"), "utf8")).rejects.toThrow();
  });

  it("a single_call reviewer has no tools, so no helper is started for it", async () => {
    const { c, tasks, plan: p } = withHelper("single_call");
    await runReviewer(c, 1, { plan: p, diff: "d", tests });
    expect(tasks[0]!.noTools).toBe(true);
    expect(tasks[0]!.mcpConfigPath).toBeUndefined();
    expect(tasks[0]!.systemText).not.toContain("pairloop-helper");
    await expect(readFile(join(runDir, "helper.json"), "utf8")).rejects.toThrow();
  });

  it("a hard plan under single_call gets tools back, and the helper with them", async () => {
    const { c, tasks, plan: p } = withHelper("single_call", "hard");
    await runReviewer(c, 1, { plan: p, diff: "d", tests });
    expect(tasks[0]!.noTools).toBeUndefined();
    expect(tasks[0]!.mcpConfigPath).toBe(join(runDir, "mcp-review.json"));
  });
});

describe("review", () => {
  it("review: json in fenced block parsed", () => {
    const r = parseReview("Here you go\n```json\n" + JSON.stringify(review({ findings: [], verdict: "accept" })) + "\n```\nbye");
    expect(r.verdict).toBe("accept");
    expect(r.findings).toEqual([]);
    expect(parseReview("noise " + JSON.stringify(review()) + " trailing").findings).toHaveLength(1);
    expect(parseReview(JSON.stringify({ verdict: "accept", summary: "ok", findings: [] })).previous).toEqual([]);
    expect(() => parseReview(JSON.stringify(review({ verdict: "maybe" })))).toThrow(ReviewError);
    expect(() => parseReview(JSON.stringify(review({ findings: [{ ...finding, severity: "huge" }] })))).toThrow(ReviewError);
    expect(() => parseReview("no json here")).toThrow(ReviewError);
  });

  it("review: malformed JSON retries once then asks human", async () => {
    const agent = new FakeAgent([{ output: "{ nope" }, { output: "still { nope" }]);
    const r = await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    expect(r).toEqual({ verdict: "ask_human", summary: "reviewer output unreadable", prompt_issues: [], plan_issues: [], findings: [], previous: [] });
    expect(await readFile(join(runDir, "findings-1.json"), "utf8")).toContain("reviewer output unreadable");
    expect(await readFile(join(runDir, "round-1.md"), "utf8")).toContain("# Review round 1");
    expect((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
    expect(await readFile(join(runDir, "review-prompt-1.md"), "utf8")).toContain("rejected");
  });

  it("review: the prompt names every verdict and what it does, so an approving reviewer doesn't have to guess the word", async () => {
    const agent = new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]);
    await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    const prompt = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    for (const v of ["accept", "fix", "escalate", "replan", "ask_human"]) expect(prompt).toMatch(new RegExp(`^- \`${v}\`: \\S`, "m"));
    expect(prompt).toContain("`verdict` is exactly one of these words:");
  });

  it("review: the reviewer is told to go through the prompt item by item, and to look before claiming something about the project", async () => {
    const agent = new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]);
    await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    const prompt = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    const at = (x: string) => prompt.indexOf(x);
    expect(at("## How to review")).toBeGreaterThan(0);
    expect(prompt).toContain("Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something.");
    expect(prompt).toContain("search the project first");
    // the same every round, so it sits in the part a prompt cache can reuse
    expect(at("## How to review")).toBeLessThan(at("## User prompt"));
  });

  it("review: what the prompt asked for and isn't done becomes a note for the person when nothing must be fixed", async () => {
    const asked = [
      { item: "a table", status: "done", where: "src/t.ts:1" },
      { item: "the role in the customer template", status: "partly", where: "it is in the product stack; the template isn't in this project" },
      { item: "a migration", status: "not_done", where: "nothing in the diff" },
    ];
    const notes = [{ title: "n", detail: "d" }];
    const run = async (over: Record<string, unknown>) => runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ asked, notes, ...over })) }])), 1, { plan, diff: "d", tests });
    const shown = [
      { title: "Only partly done: the role in the customer template", detail: "it is in the product stack; the template isn't in this project" },
      { title: "Not done: a migration", detail: "nothing in the diff" },
      { title: "n", detail: "d" },
    ];
    expect((await run({ verdict: "accept", findings: [] })).notes).toEqual(shown);
    expect((await run({ verdict: "fix", findings: [{ ...finding, severity: "optional" }] })).notes).toEqual(shown);
    expect(await readFile(join(runDir, "round-1.md"), "utf8")).toContain("- Not done: a migration: nothing in the diff");
    // a fix round comes next, and its review says what is still missing
    expect((await run({ verdict: "fix" })).notes).toEqual(notes);
    expect((await run({ verdict: "ask_human", findings: [] })).notes).toEqual(notes);
    // a reviewer that leaves the list out is still read
    expect((await run({ asked: undefined, verdict: "accept", findings: [] })).notes).toEqual(notes);
  });

  it("review: a rejected answer is kept next to the one that replaced it", async () => {
    const agent = new FakeAgent([{ output: "{ first try" }, { output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]);
    expect((await runReviewer(ctx(agent), 1, { plan, diff: "d", tests })).verdict).toBe("accept");
    expect(await readFile(join(runDir, "review-1-rejected.txt"), "utf8")).toBe("## rejected\n\nthe reviewer output is not valid JSON\n\n## answer\n\n{ first try\n");
  });

  it("review: the log entry carries tokens, list price, cash and where the price came from", async () => {
    const agent = new FakeAgent([{ output: JSON.stringify(review()), costUsd: 0.25, usage: { input: 10, cacheWrite: 0, cacheRead: 100, output: 5 } }]);
    await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(entry).toMatchObject({ tokens: { input: 10, cache_write: 0, cache_read: 100, output: 5 }, cost_usd: 0.25, cash_usd: 0, priced: "tool" });
  });

  it("review: retry can succeed", async () => {
    const agent = new FakeAgent([{ output: "{ nope" }, { output: JSON.stringify(review()) }]);
    const r = await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    expect(r.verdict).toBe("fix");
  });

  it("review: plan issues with fix verdict become replan", async () => {
    const agent = new FakeAgent([{ output: JSON.stringify(review({ plan_issues: ["plan skips auth"] })) }]);
    const r = await runReviewer(ctx(agent), 1, { plan, diff: "d", tests });
    expect(r.verdict).toBe("replan");
    expect(JSON.parse(await readFile(join(runDir, "findings-1.json"), "utf8")).verdict).toBe("replan");
  });

  it("review: diff over 4000 lines is cut with note", async () => {
    const diff = Array.from({ length: 4500 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const agent = new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]);
    await runReviewer(ctx(agent), 1, { plan, diff, tests });
    const p = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(p).toContain("l4000");
    expect(p).not.toContain("l4001");
    expect(p).toContain("[diff cut at 4000 of 4500 lines]");
    expect(p).toContain("USER-PROMPT");
    expect(p).toContain("PLAN-RAW");
    expect(p).toContain("TAIL-TEXT");
    expect(p).toContain("R<round>.<n>");
    expect(p).toContain("## Rules for `check`");
    expect(p).toContain("`npm test`");
    expect(p).toContain("`cargo test`");
  });

  it("review: round 2 prompt carries previous findings", async () => {
    const prev = parseReview(JSON.stringify(review()));
    const agent = new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [], previous: [{ id: "R1.1", status: "fixed" }] })) }]);
    await runReviewer(ctx(agent), 2, { plan, diff: "d", tests, previous: prev });
    const p = await readFile(join(runDir, "review-prompt-2.md"), "utf8");
    expect(p).toContain("Cap lets calls through");
    expect(p).toContain("previous");
  });

  it("render: round 2 has previous status table and sections in order", () => {
    const r: Review = parseReview(JSON.stringify(review({
      previous: [{ id: "R1.1", status: "partly_fixed" }],
      findings: [
        { ...finding, id: "R2.3", severity: "optional", title: "Opt" },
        { ...finding, id: "R2.2", severity: "should_fix", title: "Should", unverified: true, check: undefined },
        { ...finding, id: "R2.1" },
      ],
      prompt_issues: ["vague prompt"],
    })));
    const md = renderRound(r, 2);
    expect(md.startsWith("# Review round 2\n\nneeds work")).toBe(true);
    const at = (s: string) => md.indexOf(s);
    expect(at("## Previous round")).toBeLessThan(at("## Must fix"));
    expect(at("## Must fix")).toBeLessThan(at("## Should fix"));
    expect(at("## Should fix")).toBeLessThan(at("## Optional"));
    expect(at("## Optional")).toBeLessThan(at("## Prompt issues"));
    expect(md).toContain("| R1.1 | partly_fixed |");
    expect(md).toContain("### R2.2 Should (unverified)");
    expect(md).toContain("- Why it matters: w");
    expect(md).toContain("- Check: npm test");
    expect(md.match(/- Check:/g)).toHaveLength(2);
    expect(md).toContain("- vague prompt");
    expect(md).not.toContain("## Plan issues");
    expect(renderRound(parseReview(JSON.stringify(review({ findings: [] }))), 1)).toContain("## Must fix\n\nNone.");
  });

  it("render: hostile text cannot add headings, rows or open fences", () => {
    const r = parseReview(JSON.stringify(review({
      summary: "ok\n## Must fix\n### R9.9 fake",
      previous: [{ id: "R1.1 | fixed |\n| R9.9", status: "fixed" }],
      findings: [{ ...finding, id: "R2.1\n## Optional", title: "T\n## Must fix\n### R9.9 fake", where: "a\n## x",
        problem: "p\n## Should fix\n```\nopen", fix: "f\n## Optional", check: "c\n```" }],
    })));
    const md = renderRound(r, 2);
    const heads = md.split("\n").filter((l) => /^#{1,6} /.test(l));
    expect(heads).toEqual(["# Review round 2", "## Previous round", "## Must fix", "### R2.1 ## Optional T ## Must fix ### R9.9 fake"]);
    expect(md.split("\n").filter((l) => l.startsWith("|"))).toHaveLength(3);
    expect(md.split("\n").filter((l) => /^\s*`{3,}\s*$/.test(l) && !l.includes("````")).length % 2).toBe(0);
  });

  it("render: summary and issues cannot start a heading or fence", () => {
    for (const lead of ["## Must fix", "~~~", "> q", "- x", "3. x"]) {
      const md = renderRound(parseReview(JSON.stringify(review({ summary: `${lead}\n### R9.9 fake`, prompt_issues: [lead], findings: [] }))), 1);
      const lines = md.split("\n");
      expect(lines.filter((l) => /^#{1,6} /.test(l))).toEqual(["# Review round 1", "## Must fix", "## Prompt issues"].filter((h, i) => i < 2 || lines.includes(h)));
      expect(lines[2]!.startsWith("\\") || /^\d\\/.test(lines[2]!)).toBe(true);
      expect(lines.some((l) => l.startsWith("~~~"))).toBe(false);
    }
  });

  it("render: a fenced snippet round-trips and an unbalanced fence cannot swallow later sections", () => {
    const snippet = "```ts\nconst a = 1;\n```";
    const md = renderRound(parseReview(JSON.stringify(review({
      findings: [
        { ...finding, fix: `Do this:\n${snippet}`, problem: "broken\n```\nnever closed", check: "~~~\nrm -rf x" },
        { ...finding, id: "R1.2", severity: "optional", title: "Later" },
      ],
    }))), 1);
    const lines = md.split("\n");
    expect(md).toContain("  ```ts\n  const a = 1;\n  ```");
    // every fence opened is closed before the next heading
    let open: string | null = null;
    for (const l of lines) {
      const m = /^\s*(`{3,}|~{3,})/.exec(l);
      if (open === null) {
        if (/^#{1,6} /.test(l)) continue;
        if (m) open = m[1]!;
      } else if (m && m[1]![0] === open[0] && m[1]!.length >= open.length && l.trim() === m[1]) open = null;
      else if (/^#{1,6} /.test(l)) throw new Error(`heading inside fence: ${l}`);
    }
    expect(open).toBeNull();
    expect(lines).toContain("## Optional");
    expect(lines).toContain("### R1.2 Later");
    expect(md).toContain("  ~~~\n  rm -rf x");
  });

  it("review: a 4,500-line diff with a 5 MB line stays bounded", async () => {
    const diff = Array.from({ length: 4500 }, (_, i) => (i === 10 ? "x".repeat(5_000_000) : `l${i + 1}`)).join("\n");
    const huge = { ...tests, outputTail: "y".repeat(3_000_000) };
    const agent = new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]);
    await runReviewer(ctx(agent), 1, { plan, diff, tests: huge });
    const p = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(p.length).toBeLessThan(450_000);
    expect(p).toContain("[line cut]");
    expect(p).toContain("[diff cut at 4000 of 4500 lines]");
  });

  it("review: the prompt says what the implementer may write and can't do, and that the rest goes in notes", async () => {
    const files = { ...plan, files: ["src/a.ts", "README.md"] };
    await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), 1, { plan: files, diff: "", tests });
    const said = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(said).toContain(
      "## What the implementer can change\n\nThe implementer may write the plan's paths below, plus any path inside the project that a finding names in its `where`; it can't run commands or install packages:\n\n- `src/a.ts`\n- `README.md`",
    );
    // the fix round's own rule: a finding's `where` widens what it may write, so a file outside the plan is no note
    expect(said).toContain(
      "So a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).",
    );
    expect(said).not.toContain("may write only these paths");
    expect(said).toContain('"notes": [\n    {\n      "title": "short title",');
    // without a check before the change there is nothing to say about one
    expect(said).not.toContain("## Tests before the change");
    expect(said).not.toContain("already failed before the change");
  });

  it("review: with tests that failed before the change, the reviewer sees both outputs and is told what that means", async () => {
    const baseline: TestResult = { ran: true, exitCode: 1, passed: null, failed: null, timedOut: false, outputTail: "sh: vitest: command not found" };
    const red = { ...tests, exitCode: 1, outputTail: "AFTER-TAIL" };
    const c = ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }]));
    c.status.baseline_environment = true;
    await runReviewer(c, 1, { plan, diff: "", tests: red, baseline });
    const said = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    const after = said.indexOf("AFTER-TAIL");
    const before = said.indexOf("## Tests before the change\n\nran: true, passed: unknown, failed: unknown, exit code: 1, timed out: false");
    expect(after).toBeGreaterThan(0);
    expect(before).toBeGreaterThan(after);
    expect(said.indexOf("sh: vitest: command not found")).toBeGreaterThan(before);
    expect(said).toContain("The tests already failed before the change (above), so failing tests alone don't show the change broke something");
    expect(said).toContain("needs a `check` that runs that test alone, not the whole test command.");
    expect(said).not.toContain("the prompt may be about them");
  });

  it("review: with tests that ran and failed before the change, the reviewer is told they still have to pass", async () => {
    const baseline: TestResult = { ran: true, exitCode: 1, passed: 2, failed: 1, timedOut: false, outputTail: "FAIL test/sum.test.ts > adds\nTests: 2 passed, 1 failed" };
    await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), 1, { plan, diff: "", tests, baseline });
    const said = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(said).toContain("## Tests before the change\n\nran: true, passed: 2, failed: 1, exit code: 1, timed out: false");
    expect(said).toContain("FAIL test/sum.test.ts > adds");
    expect(said).toContain("Some tests already failed before the change (above); the prompt may be about them.");
    expect(said).toContain("the run is only accepted once the test command passes");
    expect(said).not.toContain("a failure that is in both outputs goes in `notes`");
  });

  it("review: notes are kept, rendered last for the person, and an old findings file without them still reads", async () => {
    const notes = [{ title: "Install dependencies", detail: "Run pnpm install at the repo root." }];
    const r = await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ notes })) }])), 1, { plan, diff: "", tests });
    expect(r.notes).toEqual(notes);
    const md = await readFile(join(runDir, "round-1.md"), "utf8");
    expect(md.trimEnd().endsWith("## Notes for you\n\n- Install dependencies: Run pnpm install at the repo root.")).toBe(true);
    expect(parseReview(JSON.stringify({ verdict: "accept", summary: "ok", findings: [] })).notes).toEqual([]);
    expect(renderRound({ ...review(), notes: undefined } as unknown as Review, 1)).not.toContain("Notes for you");
  });

  it("review: the prompt asks for only the JSON as the reply, with no output-file talk", async () => {
    await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), 1, { plan, diff: "", tests });
    const said = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(said).toContain("Reply with only the JSON object");
    expect(said).not.toContain("output file");
  });

  it("the stable part of the review prompt is identical across rounds", async () => {
    const run = async (round: number, previous?: Review) => {
      await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), round, { plan, diff: `d${round}`, tests, ...(previous ? { previous } : {}) });
      return readFile(join(runDir, `review-prompt-${round}.md`), "utf8");
    };
    const p1 = await run(1);
    const p2 = await run(2, parseReview(JSON.stringify(review())));
    const cut = (p: string) => p.slice(0, p.indexOf("Finding ids must be"));
    expect(cut(p1)).toBe(cut(p2));
    expect(cut(p1)).toContain("## Rules for `check`");
    expect(cut(p1)).toContain("## User prompt");
    expect(cut(p1)).toContain("## Plan");
    expect(cut(p1)).not.toContain("## Diff");
  });

  it("the test result names the failing tests above the tail", async () => {
    const failing: TestResult = { ...tests, ran: true, exitCode: 1, failed: 1, failing: ["tests/a.test.ts > adds"] };
    await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), 1, { plan, diff: "d", tests: failing });
    const p = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(p).toContain("Failing tests: tests/a.test.ts > adds\n\nLast 200 lines:");
  });

  describe("chained review", () => {
    const accept = JSON.stringify(review({ verdict: "accept", findings: [] }));
    /** A reviewer with sessions that resumes r-1, recording each task and prompt. */
    function chained(script: ConstructorParameters<typeof FakeAgent>[0], o: { stored?: Record<string, string>; config?: Record<string, unknown> } = {}) {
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
        ...o.config,
      });
      c.status = { prompt: "USER-PROMPT", sessions: o.stored ?? { reviewer: "r-1" } } as StepContext["status"];
      c.log = (m) => logs.push(m);
      return { c, tasks, prompts, logs };
    }
    const prev = () => parseReview(JSON.stringify(review()));

    it("a resumed review prompt sends only the change since the last review", async () => {
      const { c, tasks, prompts } = chained([{ output: accept }]);
      const out = await reviewRound(c, 2, { plan, diff: "+FULL-DIFF-LINE\n", since: "+SINCE-LINE\n", tests, previous: prev() });
      expect(out.carried).toBe(true);
      expect(tasks[0]!.session).toEqual({ id: "r-1", resume: true });
      const prompt = prompts[0]!;
      const file = join(runDir, "review-diff-2.diff");
      expect(await readFile(file, "utf8")).toBe("+FULL-DIFF-LINE\n");
      expect(prompt.startsWith("You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.\n\n## Output\n\nExample shape:")).toBe(true);
      expect(prompt).toContain("## What changed since your last review\n\n```diff\n+SINCE-LINE\n```");
      expect(prompt).toContain(`## Full diff\n\nThe full diff since the start is in ${file}; read it if you need it.`);
      expect(prompt).not.toContain("+FULL-DIFF-LINE");
      expect(prompt).not.toContain("## Plan");
      expect(prompt).not.toContain("## User prompt");
      expect(prompt).not.toContain("## What the implementer can change");
      const at = (x: string) => prompt.indexOf(x);
      expect(at("## Full diff")).toBeGreaterThan(at("## What changed since your last review"));
      expect(at("## Test result")).toBeGreaterThan(at("## Full diff"));
      expect(prompt).toContain("TAIL-TEXT");
      expect(at("## Previous findings")).toBeGreaterThan(at("## Test result"));
      expect(prompt).toContain("Cap lets calls through");
      expect(prompt).toContain(
        "Files changed since your last review may differ from what you read before; read them again before judging them.\nCheck the whole change for new problems, including ones the fixes introduced, not only your earlier findings.",
      );
      expect(at("Check the whole change for new problems, including ones the fixes introduced, not only your earlier findings.")).toBeGreaterThan(at("## Previous findings"));
      // the stable part leads, the round's material follows, and the two closing lines come last
      expect(at("## Rules for `check`")).toBeLessThan(at("Finding ids must be R2.<n>"));
      expect(at("Finding ids must be R2.<n>")).toBeLessThan(at("## What changed since your last review"));
      expect(at("## Output")).toBeLessThan(at("## What changed since your last review"));
      expect(prompt.trimEnd().endsWith("Check the whole change for new problems, including ones the fixes introduced, not only your earlier findings.")).toBe(true);
    });

    it("the saved full diff is copied where the reviewer can read it when the run folder is outside its folder", async () => {
      const { c, prompts } = chained([{ output: accept }]);
      const outside = await mkdtemp(join(tmpdir(), "pairloop-run-"));
      try {
        c.runDir = outside;
        await reviewRound(c, 2, { plan, diff: "+FULL\n", since: "+S\n", tests, previous: prev() });
        const copy = join(repo.root, ".pairloop", "runs", basename(outside), "review-diff-2.diff");
        expect(await readFile(copy, "utf8")).toBe("+FULL\n");
        expect(prompts[0]).toContain(`The full diff since the start is in ${copy}; read it if you need it.`);
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it("a review that starts a new session, or doesn't chain, gets the full prompt", async () => {
      const fresh = chained([{ output: accept }], { stored: {} });
      const out = await reviewRound(fresh.c, 2, { plan, diff: "+FULL\n", since: "+S\n", tests, previous: prev() });
      expect(out.carried).toBe(false);
      expect(fresh.prompts[0]).toContain("## Plan");
      expect(fresh.prompts[0]).toContain("+FULL");
      expect(fresh.prompts[0]).not.toContain("## What changed since your last review");

      const off = chained([{ output: accept }], { config: { sessions: "fresh" } });
      await reviewRound(off.c, 2, { plan, diff: "+FULL\n", since: "+S\n", tests, previous: prev() });
      expect(off.tasks[0]!.session).toBeUndefined();
      expect(off.prompts[0]).toContain("## Plan");
      expect(off.prompts[0]).not.toContain("## What changed since your last review");
    });

    it("a resumed review whose session was gone runs once more with the full prompt", async () => {
      const { c, tasks, prompts, logs } = chained([{ output: accept, session: { id: "r-9", resumed: false, fellBack: true } }, { output: accept }]);
      const out = await reviewRound(c, 2, { plan, diff: "+FULL\n", since: "+S\n", tests, previous: prev() });
      expect(out).toMatchObject({ carried: false, review: { verdict: "accept" } });
      expect(tasks.map((t) => t.session)).toEqual([{ id: "r-1", resume: true }, { id: "r-9", resume: true }]);
      expect(prompts[0]).toContain("## What changed since your last review");
      expect(prompts[1]).toContain("## Plan");
      expect(prompts[1]).toContain("+FULL");
      expect(logs).toContain("[review] the new session has none of the earlier reviews; asking again with the full prompt");
      const entries = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
      expect(entries.map((e) => e.note)).toEqual([undefined, "asked again with the full prompt"]);
    });

    it("the fresh final review starts a new session with the full prompt and writes its own files", async () => {
      const { c, tasks, prompts } = chained([{ output: accept }]);
      const out = await reviewRound(c, 2, { plan, diff: "+FULL\n", since: "+S\n", tests, previous: prev() }, { fresh: true });
      expect(out.carried).toBe(false);
      expect(tasks[0]!.session).toEqual({ id: "fake-1", resume: false });
      expect(prompts[0]).toContain("## Plan");
      expect(await readFile(join(runDir, "review-prompt-2-final.md"), "utf8")).toBe(prompts[0]);
      expect(JSON.parse(await readFile(join(runDir, "findings-2-final.json"), "utf8")).verdict).toBe("accept");
      expect(await readFile(join(runDir, "round-2-final.md"), "utf8")).toContain("# Review round 2");
      await expect(readFile(join(runDir, "findings-2.json"), "utf8")).rejects.toThrow();
      expect(c.status.sessions?.reviewer).toBe("fake-1");
    });
  });

  describe("single_call", () => {
    const accept = JSON.stringify(review({ verdict: "accept", findings: [] }));
    const need = (...paths: string[]) => JSON.stringify({ need_files: paths });
    /** A reviewer that can run without tools, recording each task and prompt. */
    function oneCall(script: ConstructorParameters<typeof FakeAgent>[0], mode: "agent" | "single_call" = "single_call", canDisableTools = true) {
      const fake = new FakeAgent(script);
      const tasks: AgentTask[] = [];
      const prompts: string[] = [];
      const agent: Agent = {
        name: "rec",
        ...(canDisableTools ? { canDisableTools: true as const } : {}),
        run: async (t) => {
          tasks.push(t);
          prompts.push(await readFile(t.promptFile, "utf8"));
          return fake.run(t);
        },
      };
      const c = ctx(agent);
      c.config = configSchema.parse({ version: 1, review: { mode }, roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } } });
      return { c, tasks, prompts };
    }

    it("the default mode is agent", () => {
      expect(ctx(new FakeAgent([])).config.review.mode).toBe("agent");
    });

    it("runs the reviewer with no tools and tells it how to ask for files", async () => {
      const { c, tasks, prompts } = oneCall([{ output: accept }]);
      await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(tasks[0]!.noTools).toBe(true);
      expect(prompts[0]).toContain("need_files");
      expect(prompts[0]).toContain("Reply with only the JSON object");
    });

    it("in agent mode the task and prompt are as before", async () => {
      const { c, tasks, prompts } = oneCall([{ output: accept }], "agent");
      await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(tasks[0]!.noTools).toBeUndefined();
      expect(prompts[0]).not.toContain("need_files");
    });

    it("an agent that can't turn tools off reviews as before", async () => {
      const { c, tasks, prompts } = oneCall([{ output: accept }], "single_call", false);
      await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(tasks[0]!.noTools).toBeUndefined();
      expect(prompts[0]).not.toContain("need_files");
    });

    it("a hard plan reviews in agent mode even with single_call", async () => {
      const { c, tasks, prompts } = oneCall([{ output: accept }]);
      await runReviewer(c, 1, { plan: { ...plan, difficulty: "hard" }, diff: "d", tests });
      expect(tasks[0]!.noTools).toBeUndefined();
      expect(prompts[0]).not.toContain("need_files");
    });

    it("a need_files answer gets the files and one more ask", async () => {
      await mkdir(join(repo.root, "src"), { recursive: true });
      await writeFile(join(repo.root, "src/a.ts"), "export const a = 1;\n");
      await mkdir(join(repo.root, ".pairloop"), { recursive: true });
      await writeFile(join(repo.root, ".pairloop/config.yaml"), "secret: 1\n");
      const { c, tasks, prompts } = oneCall([{ output: need("src/a.ts", ".pairloop/config.yaml", "../x") }, { output: accept }]);
      const r = await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(r.verdict).toBe("accept");
      expect(prompts).toHaveLength(2);
      expect(prompts[0]).not.toContain("## Files you asked for");
      const second = prompts[1]!;
      expect(second).toContain("## Files you asked for");
      expect(second).toContain("export const a = 1;");
      expect(second).toMatch(/Not shown:[\s\S]*\.pairloop\/config\.yaml/);
      expect(second).toMatch(/Not shown:[\s\S]*\.\.\/x/);
      expect(second).not.toContain("secret: 1");
      expect(tasks[1]!.noTools).toBe(true);
      // every call is logged like any other
      expect((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")).toHaveLength(2);
    });

    it("a second need_files answer is a format error, and the retry still runs", async () => {
      await writeFile(join(repo.root, "a.ts"), "x\n");
      const { c, prompts } = oneCall([{ output: need("a.ts") }, { output: need("a.ts") }, { output: accept }]);
      const r = await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(r.verdict).toBe("accept");
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain("rejected");
      expect(prompts[2]).toContain("asked for files a second time");
    });

    it("two more need_files answers leave the round unreadable", async () => {
      await writeFile(join(repo.root, "a.ts"), "x\n");
      const { c } = oneCall([{ output: need("a.ts") }, { output: need("a.ts") }, { output: need("a.ts") }]);
      const r = await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(r.verdict).toBe("ask_human");
    });

    it("an empty need_files list doesn't use up the ask: it is a wrong format, and the reviewer can still ask", async () => {
      expect(parseNeedFiles(need())).toBeUndefined();
      expect(parseNeedFiles(need("a.ts", " a.ts ", "b.ts"))).toEqual(["a.ts", "b.ts"]);
      await writeFile(join(repo.root, "a.ts"), "export const a = 1;\n");
      const { c, prompts } = oneCall([{ output: need() }, { output: need("a.ts") }, { output: accept }]);
      const r = await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(r.verdict).toBe("accept");
      expect(prompts).toHaveLength(3);
      expect(prompts[1]).toContain("rejected");
      expect(prompts[2]).toContain("## Files you asked for");
      expect(prompts[2]).toContain("export const a = 1;");
    });

    it("one ask sends at most MAX_NEED_FILES files and names the rest as not shown", async () => {
      const paths = Array.from({ length: MAX_NEED_FILES + 3 }, (_, i) => `f${i}.ts`);
      for (const p of paths) await writeFile(join(repo.root, p), `// ${p}\n`);
      const { c, prompts } = oneCall([{ output: need(...paths) }, { output: accept }]);
      await runReviewer(c, 1, { plan, diff: "d", tests });
      const second = prompts[1]!;
      expect(second).toContain(`// f${MAX_NEED_FILES - 1}.ts`);
      expect(second).not.toContain(`// f${MAX_NEED_FILES}.ts`);
      expect(second).toContain(`\`f${MAX_NEED_FILES + 2}.ts\`: over the limit of ${MAX_NEED_FILES} files for one ask`);
    });

    it("in agent mode a need_files answer is just a bad answer", async () => {
      const { c, prompts } = oneCall([{ output: need("a.ts") }, { output: accept }], "agent");
      const r = await runReviewer(c, 1, { plan, diff: "d", tests });
      expect(r.verdict).toBe("accept");
      expect(prompts[1]).toContain("rejected");
      expect(prompts[1]).not.toContain("## Files you asked for");
    });

    it("works on a resumed session: no diff file to read, files added to the short prompt", async () => {
      const fake = new FakeAgent([{ output: need("a.ts") }, { output: accept }], { sessions: true });
      const prompts: string[] = [];
      const tasks: AgentTask[] = [];
      const agent: Agent = {
        name: "rec",
        canDisableTools: true,
        ...(fake.sessions ? { sessions: fake.sessions } : {}),
        run: async (t) => {
          tasks.push(t);
          prompts.push(await readFile(t.promptFile, "utf8"));
          return fake.run(t);
        },
      };
      await writeFile(join(repo.root, "a.ts"), "TEXT-OF-A\n");
      const c = ctx(agent);
      c.config = configSchema.parse({
        version: 1, sessions: "chain", review: { mode: "single_call" },
        roles: { planner: { agent: "claude-code" }, implementer: { agent: "claude-code" }, reviewer: { agent: "claude-code" } },
      });
      c.status = { prompt: "USER-PROMPT", sessions: { reviewer: "r-1" } } as StepContext["status"];
      const r = await runReviewer(c, 2, { plan, diff: "full", since: "SINCE-DIFF", tests });
      expect(r.verdict).toBe("accept");
      expect(prompts[0]).toContain("SINCE-DIFF");
      expect(prompts[0]).not.toContain("review-diff-2.diff");
      expect(prompts[1]).toContain("TEXT-OF-A");
      expect(tasks.map((t) => t.session)).toEqual([{ id: "r-1", resume: true }, { id: "r-1", resume: true }]);
    });
  });
});
