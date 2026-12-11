import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { configSchema } from "../../src/config/schema.js";
import type { Plan, StepContext } from "../../src/steps/plan.js";
import { ReviewError, parseReview, renderRound, runReviewer, type Review } from "../../src/steps/review.js";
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

function ctx(agent: FakeAgent): StepContext {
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

  it("review: the prompt asks for only the JSON as the reply, with no output-file talk", async () => {
    await runReviewer(ctx(new FakeAgent([{ output: JSON.stringify(review({ verdict: "accept", findings: [] })) }])), 1, { plan, diff: "", tests });
    const said = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(said).toContain("Reply with only the JSON object");
    expect(said).not.toContain("output file");
  });
});
