import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readablePromptFile } from "../../src/agents/command.js";
import { EndpointAgent, fileList } from "../../src/agents/endpoint.js";
import type { AgentTask } from "../../src/agents/types.js";
import { configSchema } from "../../src/config/schema.js";
import { startHelperServer } from "../../src/helper/server.js";
import { writeHelperFiles } from "../../src/helper/wire.js";
import { RED_BUDGET, requireGreenTests } from "../../src/loop/guard.js";
import { PRESETS } from "../../src/agents/presets.js";
import { renderFinding } from "../../src/steps/review.js";
import { loadRules, MAX_RULE_FILE_BYTES } from "../../src/rules/load.js";
import { diffMembers, snapshotMembers, strayEntries, type RunMember } from "../../src/run/members.js";
import { ruleSources, type Plan, type StepContext } from "../../src/steps/plan.js";
import { runReviewer, type Finding, type Review } from "../../src/steps/review.js";
import { stuckSignals } from "../../src/steps/stuck.js";
import { runTests, type TestResult } from "../../src/steps/tests.js";
import { verifyFindings } from "../../src/steps/verify.js";
import { FakeAgent } from "../../src/agents/fake.js";

// ---- a working folder holding member repos ---------------------------------------------------------

let root: string;
let runDir: string;
let members: RunMember[];
const gitIn = async (dir: string, ...a: string[]) => (await execa("git", a, { cwd: dir })).stdout.trim();

async function repo(name: string): Promise<RunMember> {
  const dir = join(root, name);
  await mkdir(dir);
  await gitIn(dir, "init", "-q");
  await gitIn(dir, "config", "user.name", "Pairloop Test");
  await gitIn(dir, "config", "user.email", "pairloop@example.com");
  await gitIn(dir, "config", "commit.gpgsign", "false");
  await writeFile(join(dir, "README.md"), `# ${name}\n`);
  await gitIn(dir, "add", "-A");
  await gitIn(dir, "commit", "-q", "-m", "initial");
  return { name, repo: dir, tree: dir, links: [] };
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wss-")));
  members = [await repo("strapi"), await repo("web")];
  runDir = await mkdtemp(join(tmpdir(), "pairloop-wss-run-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(runDir, { recursive: true, force: true });
});

function ctx(tests: Record<string, string | null>, more: Partial<StepContext> = {}, config: Record<string, unknown> = {}): StepContext {
  return {
    root,
    members,
    workspace: { file: join(root, "shop.code-workspace"), stateDir: join(root, ".pairloop", "ws-shop"), tests },
    runDir,
    config: configSchema.parse({
      version: 1,
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
      verify: { allow: ["node", "npm test"] },
      ...config,
    }),
    status: { id: "run1", prompt: "p" } as StepContext["status"],
    agents: { planner: null, implementer: null, reviewer: null, escalation: null },
    log: () => {},
    ...more,
  };
}

/** A script in a member that prints a vitest-style summary and its own folder, and exits with `code`. */
async function script(member: string, file: string, passed: number, failed: number, code: number): Promise<void> {
  await writeFile(join(root, member, file), `console.log("cwd=" + process.cwd());\nconsole.log(" Tests  ${failed} failed | ${passed} passed");\nprocess.exit(${code});\n`);
}

const finding = (id: string, where: string, check?: string): Finding => ({
  id, severity: "must_fix", title: `t ${id}`, where, problem: "p", why: "w", fix: "f", ...(check !== undefined ? { check } : {}),
});
const review = (findings: Finding[], verdict: Review["verdict"] = "fix"): Review => ({ verdict, summary: "s", prompt_issues: [], plan_issues: [], findings, previous: [] });
const logLines = async () => (await readFile(join(runDir, "log.jsonl"), "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ---- tests ---------------------------------------------------------------------------------------------

describe("workspace steps: tests", () => {
  it("ws steps: tests run per member and counts add up", async () => {
    await script("strapi", "t.mjs", 3, 1, 1);
    await script("web", "t.mjs", 2, 0, 0);
    const r = await runTests(ctx({ strapi: "node t.mjs", web: "node t.mjs" }), 1);
    expect(r).toMatchObject({ ran: true, exitCode: 1, passed: 5, failed: 1, timedOut: false });
    expect(r.members?.map((m) => [m.name, m.command, m.exitCode, m.passed, m.failed])).toEqual([
      ["strapi", "node t.mjs", 1, 3, 1],
      ["web", "node t.mjs", 0, 2, 0],
    ]);
    // each runs in its own tree, and the output is grouped by member in member order
    expect(r.outputTail).toMatch(new RegExp(`^### strapi\\n\\ncwd=${join(root, "strapi")}\\n[\\s\\S]*\\n\\n### web\\n\\ncwd=${join(root, "web")}\\n`));
    expect(await readFile(join(runDir, "tests-1-strapi.txt"), "utf8")).toContain(`cwd=${join(root, "strapi")}`);
    expect(await readFile(join(runDir, "tests-1-web.txt"), "utf8")).toContain(`cwd=${join(root, "web")}`);
    expect((await logLines()).map((l) => [l.role, l.step, l.exit, l.note])).toEqual([
      ["tests", "test", 1, "strapi"],
      ["tests", "test", 0, "web"],
    ]);
  });

  it("ws steps: a member with no test command is skipped", async () => {
    await script("web", "t.mjs", 4, 0, 0);
    const r = await runTests(ctx({ strapi: null, web: "node t.mjs" }), 2);
    expect(r).toMatchObject({ ran: true, exitCode: 0, passed: 4, failed: 0 });
    expect(r.members?.map((m) => m.name)).toEqual(["web"]);
    expect(r.outputTail).not.toContain("### strapi");
    expect(existsSync(join(runDir, "tests-2-strapi.txt"))).toBe(false);
    // with no member to test, nothing runs
    const none = await runTests(ctx({ strapi: null, web: null }), 3);
    expect(none).toEqual({ ran: false, exitCode: null, passed: null, failed: null, timedOut: false, outputTail: "" });
  });

  it("ws steps: Tests fail names the failing members", async () => {
    await script("strapi", "t.mjs", 1, 2, 1);
    await script("web", "t.mjs", 2, 0, 0);
    const c = ctx({ strapi: "node t.mjs", web: "node t.mjs" });
    const one = await requireGreenTests(c, review([], "accept"), await runTests(c, 1), 1);
    const t = one.findings[0]!;
    expect(one.verdict).toBe("fix");
    expect(t).toMatchObject({ id: "R1.tests", title: "Tests fail", severity: "must_fix", where: "", check: "strapi: node t.mjs" });
    expect(t.problem).toMatch(/^Tests fail in strapi\./);
    expect(t.problem).toContain("`node t.mjs` failed (exit code 1)");
    expect(t.problem).not.toMatch(/\bweb\b/);
    expect(t.fix).toContain("tests-1-strapi.txt");

    await script("web", "t.mjs", 0, 3, 2);
    const two = await requireGreenTests(c, review([], "accept"), await runTests(c, 2), 2);
    expect(two.findings[0]!.problem).toMatch(/^Tests fail in strapi and web\./);
    expect(two.findings[0]!.check).toBe("strapi: node t.mjs\nweb: node t.mjs");
    expect(await readFile(join(runDir, "round-2.md"), "utf8")).toContain("Tests fail");

    // all green: the review stands
    await script("strapi", "t.mjs", 3, 0, 0);
    await script("web", "t.mjs", 3, 0, 0);
    const green = review([], "accept");
    expect(await requireGreenTests(c, green, await runTests(c, 3), 3)).toBe(green);
  });
});

// ---- checks ---------------------------------------------------------------------------------------

describe("workspace steps: Tests fail budget", () => {
  it("ws steps: six failing members of long lines stay within one project's bound and the editor still admits a file", async () => {
    const six: RunMember[] = [];
    for (const n of ["m1", "m2", "m3", "m4", "m5", "m6"]) six.push(await repo(n));
    const long = Array.from({ length: 60 }, (_, i) => `${i} ${"y".repeat(5000)}`).join("\n");
    const tests: TestResult = {
      ran: true, exitCode: 1, passed: 0, failed: 6, timedOut: false, outputTail: "",
      members: six.map((m) => ({ name: m.name, command: "npm test", exitCode: 1, passed: 0, failed: 1, timedOut: false, outputTail: long })),
    };
    const c = ctx(Object.fromEntries(six.map((m) => [m.name, "npm test"])), { members: six });
    const red = (await requireGreenTests(c, review([], "accept"), tests, 1)).findings[0]!;
    expect(red.problem.length).toBeLessThanOrEqual(RED_BUDGET);
    for (const m of six) expect(red.problem).toContain(`### ${m.name}\n\n\`npm test\` failed (exit code 1).\n\nLast lines of the output:\n\n`);
    expect(red.problem).toContain("59 yyy");
    // the fix prompt holding it still leaves room for a member file's text
    await writeFile(join(root, "m1", "a.ts"), "export const a = 1;\n");
    const promptFile = join(runDir, "fix.md");
    await writeFile(promptFile, renderFinding(red));
    let sent = "";
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        sent = JSON.parse(raw).messages.at(-1).content;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "=== FILE: m1/a.ts ===\nexport const a = 2;\n=== END FILE ===" } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const r = await new EndpointAgent({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "m" }).run({
        role: "implementer", mode: "edit", cwd: root, runDir, promptFile, systemText: "", timeoutMs: 5000, allowedPaths: ["m1/a.ts"], members: six,
      });
      expect(r.ok).toBe(true);
      expect(sent).toContain("--- begin m1/a.ts ---\nexport const a = 1;\n--- end m1/a.ts ---");
      expect(await readFile(join(root, "m1", "a.ts"), "utf8")).toBe("export const a = 2;\n");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("ws steps: each member's test output gets an equal share of the reviewer's tail", async () => {
    const big = (tag: string) => Array.from({ length: 200 }, (_, i) => `${tag}${i} ${"z".repeat(1990)}`).join("\n");
    const tests: TestResult = {
      ran: true, exitCode: 1, passed: 0, failed: 2, timedOut: false, outputTail: "",
      members: [
        { name: "strapi", command: "npm test", exitCode: 1, passed: 0, failed: 1, timedOut: false, outputTail: big("S") },
        { name: "web", command: "npm test", exitCode: 1, passed: 0, failed: 1, timedOut: false, outputTail: big("W") },
      ],
    };
    const reviewer = new FakeAgent([{ output: JSON.stringify(review([], "accept")) }]);
    await runReviewer(ctx({ strapi: "npm test", web: "npm test" }, { agents: { planner: null, implementer: null, reviewer, escalation: null } }), 1, { plan: PLAN, diff: "", tests });
    const prompt = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(prompt).toContain("Last 200 lines of each member's output, each cut to its last 200,000 characters at most:");
    const strapi = prompt.slice(prompt.indexOf("### strapi"), prompt.indexOf("### web"));
    const web = prompt.slice(prompt.indexOf("### web"), prompt.indexOf("```", prompt.indexOf("### web")));
    // both keep their newest lines, and neither is longer than its share
    expect(strapi).toContain("S199 ");
    expect(web).toContain("W199 ");
    expect(strapi.length).toBeLessThan(200_000 + 100);
    expect(web.length).toBeLessThan(200_000 + 100);
    expect(strapi).toContain("[tail cut]");
  });
});

describe("workspace steps: checks", () => {
  it("ws steps: a finding check runs in the member its path names", async () => {
    // the same check passes in strapi and fails in web
    await writeFile(join(root, "strapi", "check.mjs"), "process.exit(0);\n");
    await writeFile(join(root, "web", "check.mjs"), "process.exit(1);\n");
    const r = await verifyFindings(
      ctx({}),
      review([finding("R1.1", "web/src/a.ts:3 fn()", "node check.mjs"), finding("R1.2", "strapi/src/b.ts", "node check.mjs")]),
      1,
    );
    expect(r.findings[0]).toMatchObject({ id: "R1.1", severity: "must_fix" });
    expect(r.findings[0]!.unverified).toBeUndefined();
    expect(r.findings[1]).toMatchObject({ id: "R1.2", severity: "should_fix", verify_note: "check passed on current code" });
    expect((await logLines()).map((l) => [l.role, l.exit, l.note])).toEqual([
      ["verify", 1, "R1.1"],
      ["verify", 0, "R1.2"],
    ]);
  });

  it("ws steps: a check that changes another member is demoted and undone", async () => {
    await writeFile(join(root, "strapi", "check.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync("../web/README.md", "changed\\n");\nprocess.exit(1);\n`);
    const r = await verifyFindings(ctx({}), review([finding("R1.1", "strapi/a.ts", "node check.mjs")]), 1);
    expect(r.findings[0]).toMatchObject({ unverified: true, verify_note: "check changed files" });
    expect(await readFile(join(root, "web", "README.md"), "utf8")).toBe("# web\n");
  });

  it("ws steps: a check that writes beside its member is named in a warning the same round", async () => {
    await writeFile(join(root, "strapi", "check.mjs"), `import { writeFileSync } from "node:fs";\nwriteFileSync("../x.txt", "x");\nprocess.exit(1);\n`);
    await writeFile(join(root, "already.txt"), "old\n");
    const logs: string[] = [];
    await verifyFindings(ctx({}, { log: (m) => logs.push(m) }), review([finding("R1.1", "strapi/a.ts", "node check.mjs")]), 1);
    expect(logs.filter((l) => !l.startsWith("[verify] "))).toEqual([`warning: x.txt appeared at the top of ${root} while finding checks ran; it is in no repo, so no patch carries it`]);
  });

  it("ws steps: a finding with no or an unknown member is unverified and never runs", async () => {
    // if any of these ran, it would leave a marker where it ran
    const mark = `import { writeFileSync } from "node:fs";\nwriteFileSync("ran.txt", "x");\nprocess.exit(1);\n`;
    for (const d of [root, join(root, "strapi"), join(root, "web")]) await writeFile(join(d, "mark.mjs"), mark);
    const wheres = ["", "nope/a.ts:1", "../x.ts", "/etc/passwd", "strapi", "strapi/", "strapi/.", "strapi/. fn()", "a.ts"];
    const r = await verifyFindings(ctx({}), review(wheres.map((w, i) => finding(`R1.${i + 1}`, w, "node mark.mjs"))), 1);
    for (const f of r.findings) expect(f).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "names no workspace member" });
    for (const d of [root, join(root, "strapi"), join(root, "web")]) expect(existsSync(join(d, "ran.txt"))).toBe(false);
    expect(await logLines()).toEqual([]);
    expect(await readFile(join(runDir, "round-1.md"), "utf8")).toContain("unverified: names no workspace member");
  });
});

// ---- prompts ----------------------------------------------------------------------------------------

const PLAN: Plan = { goal: "g", files: ["strapi/a.ts"], steps: ["s"], checks: [], difficulty: "easy", raw: "## Goal\ng\n" };
const NO_TESTS: TestResult = { ran: false, exitCode: null, passed: null, failed: null, timedOut: false, outputTail: "" };

describe("workspace steps: prompts", () => {
  it("ws steps: the reviewer prompt lists the members, the paths and the check prefix, and says what is outside every repo", async () => {
    await writeFile(join(root, "notes.txt"), "lost\n");
    await mkdir(join(root, "tmp"));
    await mkdir(join(root, ".pairloop", "runs", "run1"), { recursive: true });
    const reviewer = new FakeAgent([{ output: JSON.stringify(review([], "accept")) }]);
    const c = ctx({ strapi: "npm test", web: null }, { agents: { planner: null, implementer: null, reviewer, escalation: null } });
    await runReviewer(c, 1, { plan: PLAN, diff: "", tests: NO_TESTS });
    const prompt = await readFile(join(runDir, "review-prompt-1.md"), "utf8");
    expect(prompt).toContain("`strapi`, `web`");
    expect(prompt).toContain("starts with the repo's folder name");
    expect(prompt).toContain("`<repo>: `");
    expect(prompt).toContain("Tests were not run (no member has a test command).");
    expect(prompt).toMatch(/## Files outside every repo\n\n.*`notes\.txt`, `tmp\/`/);
    expect(prompt).not.toContain(".pairloop");
  });

  it("ws steps: the planner prompt lists the members and the acceptance check prefix", async () => {
    const planner = new FakeAgent([{ output: "## Goal\ng\n\n## Files\n- `strapi/a.ts`\n\n## Steps\n1. s\n\n## Acceptance checks\n- `strapi: npm test`\n\n## Difficulty\neasy\n" }]);
    const { runPlanner } = await import("../../src/steps/plan.js");
    const plan = await runPlanner(ctx({ strapi: "npm test", web: null }, { agents: { planner, implementer: null, reviewer: null, escalation: null } }));
    expect(plan.checks).toEqual(["strapi: npm test"]);
    const prompt = await readFile(join(runDir, "plan-prompt.md"), "utf8");
    expect(prompt).toContain("`strapi`, `web`");
    expect(prompt).toContain("`strapi/src/index.ts`");
    expect(prompt).toContain("`strapi: npm test`");
    // nothing runs a plan's acceptance checks: the prompt promises no run
    expect(prompt).toContain("Acceptance checks are not run automatically; the reviewer judges the change against them.");
    expect(prompt).not.toMatch(/check runs in every repo/);
  });
});

// ---- the endpoint editor and the helper --------------------------------------------------------------

describe("workspace steps: file access", () => {
  let server: Server;
  let replies: string[];
  let bodies: any[];
  beforeEach(async () => {
    replies = [];
    bodies = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += c));
      req.on("end", () => {
        bodies.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: replies.shift() ?? "ok" } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  });
  afterEach(async () => {
    await new Promise((r) => server.close(r));
  });
  const base = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const userText = (i: number) => bodies[i]!.messages.at(-1).content as string;

  async function task(over: Partial<AgentTask>): Promise<AgentTask> {
    const promptFile = join(runDir, "p.md");
    await writeFile(promptFile, "PROMPT");
    return { role: "implementer", mode: "edit", cwd: root, runDir, promptFile, systemText: "", timeoutMs: 5000, members, ...over };
  }

  it("ws steps: the editor writes strapi/a.ts into the strapi tree and refuses ../x, a non-member and an ignored file in a member", async () => {
    await writeFile(join(root, "web", ".gitignore"), ".env\n");
    await writeFile(join(root, "web", ".env"), "SECRET=1\n");
    await writeFile(join(root, "strapi", "a.ts"), "old\n");
    const blocks = ["strapi/a.ts", "web/new.ts", "../x", "other/y.ts", "top.ts", "web/.env"].map((p) => `=== FILE: ${p} ===\nnew ${p}\n=== END FILE ===`);
    replies.push(blocks.join("\n"));
    // the first answer is refused whole; the retry, without the refused paths, applies (one EDIT, one new FILE)
    replies.push("=== EDIT: strapi/a.ts ===\n<<<<<<< SEARCH\nold\n=======\nnew strapi/a.ts\n>>>>>>> REPLACE\n=== END EDIT ===\n=== FILE: web/new.ts ===\nnew web/new.ts\n=== END FILE ===");
    const r = await new EndpointAgent({ endpoint: base(), model: "m" }).run(
      await task({ allowedPaths: ["strapi/a.ts", "web/new.ts", "../x", "other/y.ts", "top.ts", "web/.env"] }),
    );
    expect(r.ok).toBe(true);
    expect(await readFile(join(root, "strapi", "a.ts"), "utf8")).toBe("new strapi/a.ts\n");
    expect(await readFile(join(root, "web", "new.ts"), "utf8")).toBe("new web/new.ts\n");
    expect(existsSync(join(root, "top.ts"))).toBe(false);
    expect(existsSync(join(root, "other"))).toBe(false);
    expect(existsSync(join(root, "..", "x"))).toBe(false);
    expect(await readFile(join(root, "web", ".env"), "utf8")).toBe("SECRET=1\n");
    const retry = userText(1);
    expect(retry).toContain("- ../x: not in a workspace member");
    expect(retry).toContain("- other/y.ts: not in a workspace member");
    expect(retry).toContain("- top.ts: not in a workspace member");
    expect(retry).toContain("- web/.env: ignored by git");
    expect(retry).not.toContain("- strapi/a.ts:");
    // the model saw the member file's text under its prefixed path, and never the ignored file
    const sent = userText(0);
    expect(sent).toContain("### strapi/a.ts\n\n--- begin strapi/a.ts ---\nold\n--- end strapi/a.ts ---");
    expect(sent).toContain("### web/new.ts\n(new file; it doesn't exist yet)");
    expect(sent).not.toContain("SECRET=1");
    expect(sent).toMatch(/Only these paths may be written:\nstrapi\/a\.ts\nweb\/new\.ts\n/);
  });

  it("ws steps: an EDIT for a path in no member is refused as a FILE is, before any other check", async () => {
    const editOf = (p: string) => `=== EDIT: ${p} ===\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n=== END EDIT ===`;
    replies.push(["other/y.ts", "../x", "top.ts"].map(editOf).join("\n"), ["other/y.ts", "../x", "top.ts"].map(editOf).join("\n"));
    const r = await new EndpointAgent({ endpoint: base(), model: "m" }).run(await task({ allowedPaths: ["other/y.ts", "../x", "top.ts"] }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe(
      "the edits could not be applied after one retry, so nothing was written:\n- other/y.ts: not in a workspace member\n- ../x: not in a workspace member\n- top.ts: not in a workspace member",
    );
  });

  it("ws steps: an endpoint planner gets every member's files with the member prefix, and nothing at the top", async () => {
    await writeFile(join(root, "web", ".gitignore"), ".env\n");
    await writeFile(join(root, "web", ".env"), "SECRET=1\n");
    await writeFile(join(root, "stray.txt"), "x\n");
    // the Windows prompt copy sits in the working folder's own .pairloop, outside every member
    const promptFile = join(runDir, "plan-prompt.md");
    await writeFile(promptFile, "PROMPT");
    const copy = await readablePromptFile({ role: "planner", mode: "read_only", cwd: root, runDir, promptFile, systemText: "", timeoutMs: 1 }, promptFile);
    expect(copy).toBe(join(root, ".pairloop", "runs", runDir.split("/").at(-1)!, "plan-prompt.md"));
    const list = await fileList(root, members);
    expect(list).toContain("\nstrapi/README.md\n");
    expect(list).toContain("\nweb/README.md\n");
    expect(list).toContain("web/.gitignore");
    expect(list).not.toContain(".env");
    expect(list).not.toContain("stray.txt");
    expect(list).not.toContain(".pairloop");
    expect(list).not.toContain("plan-prompt.md");
  });

  /** Links in strapi: a folder and a file in web, a folder and a file outside the working folder. */
  async function links(): Promise<string> {
    const outside = await mkdtemp(join(tmpdir(), "pairloop-wss-link-"));
    await writeFile(join(outside, "secret.txt"), "OUTSIDE SECRET\n");
    await writeFile(join(root, "web", "w.txt"), "WEB TEXT\n");
    await symlink(join(root, "web"), join(root, "strapi", "to-web"));
    await symlink(join(root, "web", "w.txt"), join(root, "strapi", "web-file.txt"));
    await symlink(outside, join(root, "strapi", "out"));
    await symlink(join(outside, "secret.txt"), join(root, "strapi", "out.txt"));
    return outside;
  }
  const LINKED = ["strapi/to-web/w.txt", "strapi/web-file.txt", "strapi/out/secret.txt", "strapi/out.txt"];

  it("ws steps: the editor follows no link out of a member, to another member or outside", async () => {
    const outside = await links();
    try {
      // as FILE blocks, then (the retry) as EDIT blocks: refused the same way both times
      replies.push(LINKED.map((p) => `=== FILE: ${p} ===\nchanged\n=== END FILE ===`).join("\n"));
      replies.push(LINKED.map((p) => `=== EDIT: ${p} ===\n<<<<<<< SEARCH\nWEB TEXT\n=======\nchanged\n>>>>>>> REPLACE\n=== END EDIT ===`).join("\n"));
      const r = await new EndpointAgent({ endpoint: base(), model: "m" }).run(await task({ allowedPaths: LINKED }));
      expect(r.ok).toBe(false);
      for (const p of LINKED) expect(r.error).toContain(p);
      expect(userText(0)).not.toContain("WEB TEXT");
      expect(userText(0)).not.toContain("OUTSIDE SECRET");
      expect(await readFile(join(root, "web", "w.txt"), "utf8")).toBe("WEB TEXT\n");
      expect(await readFile(join(outside, "secret.txt"), "utf8")).toBe("OUTSIDE SECRET\n");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("ws steps: the helper follows no link out of a member, to another member or outside", async () => {
    const outside = await links();
    await writeFile(join(root, "strapi", "a.ts"), "export const alpha = 1;\n");
    await writeHelperFiles(runDir, root, "build", { endpoint: base(), model: "tiny", api: "openai" }, members);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([startHelperServer({ runDir, transport: a }), client.connect(b)]);
    try {
      const out = await client.callTool({ name: "helper_read", arguments: { paths: ["strapi/a.ts", ...LINKED] } });
      const text = (out as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
      for (const p of LINKED) expect(text).toContain(`${p}: `);
      expect(userText(0)).not.toContain("WEB TEXT");
      expect(userText(0)).not.toContain("OUTSIDE SECRET");
    } finally {
      await client.close();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("ws steps: the file list shares its cap fairly and names the members it cut", async () => {
    await mkdir(join(root, "strapi", "many"));
    for (let i = 0; i < 2500; i++) await writeFile(join(root, "strapi", "many", `f${String(i).padStart(4, "0")}.ts`), "");
    for (let i = 0; i < 10; i++) await writeFile(join(root, "web", `w${i}.ts`), "");
    const list = await fileList(root, members);
    const lines = list.trim().split("\n").slice(2);
    expect(lines).toHaveLength(2000);
    // web's 11 files all show; strapi takes the rest of the room, and only strapi is named as cut
    expect(lines.filter((l) => l.startsWith("web/"))).toHaveLength(11);
    expect(lines.filter((l) => l.startsWith("strapi/"))).toHaveLength(1989);
    expect(list).toContain("Files in the workspace's repos (showing 2,000 of 2,512; the rest of strapi is left out):");
  });

  it("ws steps: aider in a workspace run keeps its history in the run folder and looks for no repo; single-repo argv unchanged", async () => {
    const t = await task({ role: "implementer" });
    const { members: _m, ...single } = t;
    const rc = { agent: "aider" } as Parameters<typeof PRESETS.aider.argv>[1];
    const one = PRESETS.aider!.argv(single, rc, "p");
    expect(one).toEqual(["--message-file", t.promptFile, "--yes-always", "--no-auto-commits", "--no-dirty-commits", "--no-gitignore"]);
    expect(PRESETS.aider!.argv(t, rc, "p")).toEqual([
      ...one,
      "--no-git",
      "--chat-history-file", join(runDir, "aider.chat.history.md"),
      "--input-history-file", join(runDir, "aider.input.history"),
    ]);
  });

  it("ws steps: the helper reads only member files", async () => {
    await writeFile(join(root, "strapi", "a.ts"), "export const alpha = 1;\n");
    await writeFile(join(root, "web", ".gitignore"), ".env\n");
    await writeFile(join(root, "web", ".env"), "SECRET=1\n");
    await writeFile(join(root, "top.txt"), "TOP\n");
    await mkdir(join(root, ".pairloop", "runs", "r"), { recursive: true });
    await writeFile(join(root, ".pairloop", "runs", "r", "prompt.md"), "PROMPT COPY\n");
    await writeHelperFiles(runDir, root, "build", { endpoint: base(), model: "tiny", api: "openai" }, members);
    const cfg = JSON.parse(await readFile(join(runDir, "helper.json"), "utf8"));
    expect(cfg.root).toBe(root);
    expect(cfg.members).toEqual([
      { name: "strapi", tree: join(root, "strapi") },
      { name: "web", tree: join(root, "web") },
    ]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([startHelperServer({ runDir, transport: a }), client.connect(b)]);
    try {
      const out = await client.callTool({ name: "helper_read", arguments: { paths: ["strapi/a.ts", "web/.env", "top.txt", ".pairloop/runs/r/prompt.md", "../x", "strapi/../web/.env"] } });
      const text = (out as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
      const sent = userText(0);
      expect(sent).toContain("### strapi/a.ts");
      expect(sent).toContain("export const alpha = 1;");
      for (const no of ["SECRET=1", "TOP", "PROMPT COPY"]) expect(sent).not.toContain(no);
      expect(text).toContain("web/.env: ignored by git");
      expect(text).toContain("top.txt: not in a workspace member");
      expect(text).toContain(".pairloop/runs/r/prompt.md: not in a workspace member");
      expect(text).toContain("../x: not in a workspace member");
      // without paths it sees the members' file list
      await client.callTool({ name: "helper_search", arguments: { question: "where?" } });
      expect(userText(1)).toContain("strapi/a.ts");
      expect(userText(1)).not.toContain("top.txt");
    } finally {
      await client.close();
    }
  });
});

// ---- stuck signals ------------------------------------------------------------------------------------

describe("workspace steps: stuck", () => {
  it("ws steps: stuck signals use the combined diff and test counts (an unchanged diff in every member is stuck, a change in one member is not)", async () => {
    const sha = (d: string) => createHash("sha256").update(d).digest("hex");
    const start = await snapshotMembers(members, "run1", "start");
    await writeFile(join(root, "strapi", "a.ts"), "a\n");
    const first = sha(await diffMembers(members, start));
    const tests = (passed: number): TestResult => ({ ...NO_TESTS, ran: true, exitCode: 1, passed, failed: 1 });
    const r = (diff: string, passed: number) => ({ diff, tests: tests(passed), review: review([]) });
    // nothing changed in any member since the last round
    expect(stuckSignals(r(first, 5), r(sha(await diffMembers(members, start)), 5))).toEqual(["no change"]);
    // a change in one member only is progress
    await writeFile(join(root, "web", "b.ts"), "b\n");
    expect(stuckSignals(r(first, 5), r(sha(await diffMembers(members, start)), 5))).toEqual([]);
    // the combined count went down
    expect(stuckSignals(r(first, 5), r(sha(await diffMembers(members, start)), 4))).toEqual(["tests worse"]);
  });
});

// ---- member rules and the top of the working folder ----------------------------------------------------

describe("workspace steps: member rules and stray files", () => {
  it("ws steps: a member's rules are read only from inside it, as regular files under the size cap, never thrown", async () => {
    const outside = await mkdtemp(join(tmpdir(), "pairloop-wss-out-"));
    try {
      await writeFile(join(outside, "shared.md"), "OUTSIDE RULE\n");
      const rulesOf = (m: string) => join(root, m, ".pairloop", "rules");
      await mkdir(rulesOf("strapi"), { recursive: true });
      await mkdir(rulesOf("web"), { recursive: true });
      await writeFile(join(rulesOf("strapi"), "shared.md"), "STRAPI RULE\n");
      await symlink(join(outside, "shared.md"), join(rulesOf("web"), "shared.md"));
      await writeFile(join(rulesOf("web"), "reviewer.md"), "x".repeat(MAX_RULE_FILE_BYTES + 1));
      await mkdir(join(rulesOf("strapi"), "reviewer.md"));
      const r = await loadRules(ruleSources(ctx({})), "reviewer", 100_000);
      expect(r.text).toContain("STRAPI RULE");
      expect(r.text).not.toContain("OUTSIDE RULE");
      expect(r.text).not.toContain("xxxx");
      expect(r.notes.join("\n")).toMatch(/web\/\.pairloop\/rules\/shared\.md: it resolves outside/);
      expect(r.notes.join("\n")).toMatch(/web\/\.pairloop\/rules\/reviewer\.md: \d+ KB is over the 256 KB limit/);
      expect(r.notes.join("\n")).toMatch(/strapi\/\.pairloop\/rules\/reviewer\.md: not a file/);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("ws steps: strayEntries names what sits at the top of the working folder outside every member and .pairloop", async () => {
    expect(await strayEntries(root, members)).toEqual([]);
    await writeFile(join(root, "notes.txt"), "x\n");
    await mkdir(join(root, "tmp"));
    await mkdir(join(root, ".pairloop", "runs"), { recursive: true });
    expect(await strayEntries(root, members)).toEqual(["notes.txt", "tmp/"]);
    expect((await readdir(root)).sort()).toEqual([".pairloop", "notes.txt", "strapi", "tmp", "web"]);
  });
});

// ---- single repo --------------------------------------------------------------------------------------

describe("single repo", () => {
  it("single repo: tests, checks and editor paths behave as before", async () => {
    const only: RunMember[] = [members[0]!];
    const solo = { ...only[0]!, name: "" };
    const single: StepContext = {
      ...ctx({}),
      root: solo.tree,
      members: [solo],
      config: configSchema.parse({
        version: 1,
        roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
        verify: { allow: ["node"] },
        tests: { command: "node t.mjs" },
      }),
    };
    delete single.workspace;
    await script("strapi", "t.mjs", 2, 1, 1);
    await writeFile(join(solo.tree, "check.mjs"), "process.exit(1);\n");
    // tests: one run in the project, its output as it is, in tests-<round>.txt
    const t = await runTests(single, 1);
    expect(t).toMatchObject({ ran: true, exitCode: 1, passed: 2, failed: 1 });
    expect(t.members).toBeUndefined();
    expect(t.outputTail).not.toContain("###");
    expect(t.outputTail.startsWith(`cwd=${solo.tree}`)).toBe(true);
    expect(existsSync(join(runDir, "tests-1.txt"))).toBe(true);
    // checks: a path without a member prefix runs in the project
    const v = await verifyFindings(single, review([finding("R1.1", "src/a.ts:1", "node check.mjs")]), 1);
    expect(v.findings[0]).toMatchObject({ severity: "must_fix" });
    expect(v.findings[0]!.unverified).toBeUndefined();
    // Tests fail: the project's command, no member named
    const red = await requireGreenTests(single, review([], "accept"), t, 1);
    expect(red.findings[0]).toMatchObject({ title: "Tests fail", check: "node t.mjs" });
    expect(red.findings[0]!.problem.startsWith("`node t.mjs` failed (exit code 1).")).toBe(true);
    // editor: paths are the project's own, no prefix
    const promptFile = join(runDir, "p.md");
    await writeFile(promptFile, "PROMPT");
    const server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: "=== FILE: src/b.ts ===\nb\n=== END FILE ===" } }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const r = await new EndpointAgent({ endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "m" }).run({
        role: "implementer", mode: "edit", cwd: solo.tree, runDir, promptFile, systemText: "", timeoutMs: 5000, allowedPaths: ["src/b.ts"],
      });
      expect(r.ok).toBe(true);
      expect(await readFile(join(solo.tree, "src", "b.ts"), "utf8")).toBe("b\n");
    } finally {
      await new Promise((r) => server.close(r));
    }
    expect(await fileList(solo.tree)).toMatch(/Files in the project:\n/);
  });
});
