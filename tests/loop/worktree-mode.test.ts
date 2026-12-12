import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import type { RoleName } from "../../src/config/schema.js";
import { resumeLoop, runLoop, type LoopOptions } from "../../src/loop/orchestrator.js";
import { applyRun } from "../../src/commands/apply.js";
import { restoreRun } from "../../src/commands/restore.js";
import { statusText } from "../../src/commands/status.js";
import { removeLiveWorktreesSync } from "../../src/git/git.js";
import { abandonActiveRunSync } from "../../src/run/active.js";
import { readStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";

const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;
const PLAN = `## Goal\nMake the tests pass.\n\n## Files\n- \`score.txt\`\n\n## Steps\n1. Write score.txt\n\n## Acceptance checks\n- \`node check.mjs\`\n\n## Difficulty\neasy\n`;
const review = (verdict: string): FakeStep => ({ output: JSON.stringify({ verdict, summary: `reviewer said ${verdict}`, findings: [] }) });
const score = (passed: number, failed: number): FakeStep => ({ write: { "score.txt": `${passed} ${failed}\n` } });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let head: string;
let branches: string;
let logs: string[];
const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout.trim();

async function config(extra: string[] = []): Promise<void> {
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: codex }",
      "  reviewer: { agent: claude-code }",
      "  escalation: none",
      "loop: { max_fix_rounds: 2, difficulty_gate: true, verify_findings: true }",
      // check.mjs fails until a step writes score.txt; the check before any change is tested in orchestrator.test.ts
      'tests: { command: "node check.mjs", timeout_s: 30, baseline: false }',
      'verify: { allow: ["node check.mjs"] }',
      "git: { require_clean: true }",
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
  head = await git("rev-parse", "HEAD");
  branches = await git("for-each-ref", "refs/heads", "refs/tags");
  logs = [];
  await config();
});

afterEach(async () => {
  // a worktree run never commits, moves a branch or stages anything in the project
  expect(await git("rev-parse", "HEAD")).toBe(head);
  expect(await git("for-each-ref", "refs/heads", "refs/tags")).toBe(branches);
  expect(await git("diff", "--cached", "--name-only")).toBe("");
  expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  const locks = await readdir(join(root, ".pairloop", "locks")).catch(() => [] as string[]);
  expect(locks).toEqual([]);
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

const opts = (s: Script, more: Partial<LoopOptions> = {}): LoopOptions => ({ agents: agents(s), log: (m) => logs.push(m), worktree: true, ...more });
const run = (s: Script, more: Partial<LoopOptions> = {}) => runLoop(root, "make the tests pass", opts(s, more));
const happy: Script = { planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("accept")] };
const runDir = (id: string) => join(root, ".pairloop", "runs", id);
const treeOf = (id: string) => join(root, ".pairloop", "worktrees", id);

/** Every file in the project outside .git and .pairloop, with a hash of its bytes. */
async function hashTree(dir: string, base = dir, out: Record<string, string> = {}): Promise<Record<string, string>> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    const rel = relative(base, p);
    if (rel === ".git" || rel === ".pairloop") continue;
    if (e.isDirectory()) await hashTree(p, base, out);
    else out[rel] = createHash("sha256").update(await readFile(p)).digest("hex");
  }
  return out;
}

describe("worktree mode", () => {
  it("worktree mode: a run stopped by its tests before any change removes its worktree and points at worktree.setup", async () => {
    await config();
    const file = join(root, ".pairloop", "config.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace('command: "node check.mjs", timeout_s: 30, baseline: false', `command: "echo 'sh: vitest: command not found'; exit 127", timeout_s: 30, baseline: true`));
    await writeFile(join(root, "yarn.lock"), "# yarn\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "broken");
    head = await git("rev-parse", "HEAD");
    branches = await git("for-each-ref", "refs/heads", "refs/tags");
    const r = await run({ planner: [], implementer: [], reviewer: [] });
    expect(r.exitCode).toBe(3);
    expect(r.status).toMatchObject({ state: "stopped", baseline_due: true, baseline_environment: true });
    // installing in this worktree would be lost with it: the hint is the setting that installs in every worktree
    expect(logs).toContain("the worktree has no dependencies installed: set worktree.setup (e.g. yarn install --frozen-lockfile) or worktree.link");
    expect(logs.some((l) => l.startsWith("Install dependencies"))).toBe(false);
    // nothing changed: the worktree and its snapshot refs go, and no patch is written
    expect(existsSync(treeOf(r.runId))).toBe(false);
    expect(existsSync(join(runDir(r.runId), "result.patch"))).toBe(false);
    expect(await git("for-each-ref", `refs/pairloop/${r.runId}`)).toBe("");
    expect(logs).toContain(`[worktree] removed ${treeOf(r.runId)}: the run stopped before any change`);
    expect(logs.at(-1)).toBe("Fix that, then run the same prompt again (or add --allow-failing-tests to go ahead anyway).");
    expect(logs.filter((l) => /\b(?:resume|restore|apply|discard)\b|^Patch:|^Worktree:/.test(l))).toEqual([]);
  });

  it("worktree mode: agent edits land in the worktree, not the project", async () => {
    const r = await run(happy);
    expect(r.exitCode).toBe(0);
    expect(r.status.worktree).toBe(treeOf(r.runId));
    expect(existsSync(join(root, "score.txt"))).toBe(false);
    expect(await readFile(join(treeOf(r.runId), "score.txt"), "utf8")).toBe("3 0\n");
    // the run folder lives in the project, not in the worktree
    expect((await readStatus(runDir(r.runId))).worktree).toBe(treeOf(r.runId));
    expect(existsSync(join(treeOf(r.runId), ".pairloop", "runs"))).toBe(false);
    // HEAD in the worktree is detached at the start commit
    expect(r.status.head).toEqual({ commit: head, branch: null });
    const text = logs.join("\n");
    expect(text).toContain(`Worktree: ${treeOf(r.runId)}`);
    expect(text).toContain(`Patch: ${join(runDir(r.runId), "result.patch")}`);
    expect(text).toContain(`pairloop apply ${r.runId}`);
    expect(text).toContain(`pairloop discard ${r.runId}`);
  });

  it("worktree mode: project files, index and HEAD hash the same before and after, except a file the user edits during the run", async () => {
    // the user has uncommitted work of their own when the run starts
    await writeFile(join(root, "README.md"), "# test\n\nmine\n");
    await writeFile(join(root, "notes.txt"), "draft\n");
    const index = await git("ls-files", "-s", "--debug");
    const before = await hashTree(root);
    const implementer: Agent = {
      name: "user-and-agent",
      async run(task: AgentTask) {
        await writeFile(join(root, "notes.txt"), "the user kept typing\n");
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        await writeFile(join(task.cwd, "README.md"), "# agent\n");
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ ...happy, implementer });
    expect(r.exitCode).toBe(0);
    const after = await hashTree(root);
    expect({ ...after, "notes.txt": "-" }).toEqual({ ...before, "notes.txt": "-" });
    expect(after["notes.txt"]).not.toBe(before["notes.txt"]);
    expect(await git("ls-files", "-s", "--debug")).toBe(index);
    // the worktree started from the user's changes, not bare HEAD
    expect(await readFile(join(treeOf(r.runId), "notes.txt"), "utf8")).toBe("draft\n");
  });

  it("worktree mode: result.patch applies cleanly to the project with git apply --check", async () => {
    const bytes = Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]);
    const implementer: Agent = {
      name: "binary",
      async run(task: AgentTask) {
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        await writeFile(join(task.cwd, "blob.bin"), bytes);
        await rm(join(task.cwd, "README.md"));
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ ...happy, implementer });
    expect(r.exitCode).toBe(0);
    const patch = join(runDir(r.runId), "result.patch");
    const text = await readFile(patch, "utf8");
    expect(text).toMatch(/^diff --git a\/README\.md b\/README\.md/m);
    expect(text).toContain("GIT binary patch");
    await execa("git", ["apply", "--check", patch], { cwd: root });
    // and applying it gives the worktree's files
    await execa("git", ["apply", patch], { cwd: root });
    expect(await readFile(join(root, "score.txt"), "utf8")).toBe("3 0\n");
    expect(Buffer.compare(await readFile(join(root, "blob.bin")), bytes)).toBe(0);
    expect(existsSync(join(root, "README.md"))).toBe(false);
    await git("checkout", "--", "README.md");
    await rm(join(root, "score.txt"));
    await rm(join(root, "blob.bin"));
  });

  it("worktree mode: a run that stops (exit 3) and one that errors still write result.patch", async () => {
    const stopped = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    expect(stopped.exitCode).toBe(3);
    expect(await readFile(join(runDir(stopped.runId), "result.patch"), "utf8")).toMatch(/score\.txt/);

    const failed = await run({ planner: [{ output: PLAN }], implementer: [{ write: { "half.txt": "x\n" }, exitCode: 2 }] });
    expect(failed.exitCode).toBe(1);
    expect(failed.status.state).toBe("error");
    expect(await readFile(join(runDir(failed.runId), "result.patch"), "utf8")).toMatch(/half\.txt/);
    // where the work is comes first, the resume line last, and no take-or-drop line competes with it
    expect(logs.at(-1)).toBe(`Fix the cause, then pairloop resume ${failed.runId} runs build again.`);
    expect(logs.at(-2)).toBe(`Patch: ${join(runDir(failed.runId), "result.patch")}`);
    expect(logs.filter((l) => l.includes(`apply ${failed.runId}`))).toEqual([]);
    logs = [];

    const ac = new AbortController();
    const slow: Agent = {
      name: "slow",
      async run(task: AgentTask) {
        await writeFile(join(task.cwd, "partial.txt"), "p\n");
        ac.abort();
        return { ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: 1, error: "aborted" };
      },
    };
    const cut = await run({ planner: [{ output: PLAN }], implementer: slow }, { signal: ac.signal });
    expect(cut.status.state).toBe("interrupted");
    expect(logs.at(-1)).toBe(`Interrupted during build; pairloop resume ${cut.runId} continues from there.`);
    expect(logs.filter((l) => l.includes(`apply ${cut.runId}`))).toEqual([]);
    expect(await readFile(join(runDir(cut.runId), "result.patch"), "utf8")).toMatch(/^diff --git a\/partial\.txt b\/partial\.txt/m);

    // a planner-only error leaves nothing changed: the patch is an empty file
    const empty = await run({ planner: [{ exitCode: 1 }] });
    expect(empty.exitCode).toBe(1);
    expect(await readFile(join(runDir(empty.runId), "result.patch"), "utf8")).toBe("");
  });

  it("worktree mode: require_clean true with a dirty project still runs", async () => {
    await writeFile(join(root, "dirty.txt"), "uncommitted\n");
    const r = await run(happy);
    expect(r.exitCode).toBe(0);
    expect(logs.join("\n")).toMatch(/starts from HEAD plus your current changes/);
    expect(await readFile(join(root, "dirty.txt"), "utf8")).toBe("uncommitted\n");
  });

  it("worktree mode: an agent commit inside the worktree stops the run", async () => {
    const committer: Agent = {
      name: "committer",
      async run(task: AgentTask) {
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        const g = (...a: string[]) => execa("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...a], { cwd: task.cwd });
        await g("add", "score.txt");
        await g("commit", "-q", "-m", "agent work");
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ planner: [{ output: PLAN }], implementer: committer });
    expect(r.exitCode).toBe(3);
    expect(r.status.reason).toMatch(/^implementer made a commit \(\w+ agent work\)/);
    expect(r.status.reason).toContain(treeOf(r.runId));
    expect(existsSync(join(runDir(r.runId), "result.patch"))).toBe(true);
  });

  it("worktree mode: resume continues in the same worktree", async () => {
    const first = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    expect(first.exitCode).toBe(3);
    await writeFile(join(root, "mine.txt"), "user\n");
    const r = await resumeLoop(root, first.runId, opts({ reviewer: [review("accept")] }, { worktree: undefined }));
    expect(r.exitCode).toBe(0);
    expect(r.status.worktree).toBe(first.status.worktree);
    expect(await readFile(join(treeOf(r.runId), "score.txt"), "utf8")).toBe("3 0\n");
    expect(existsSync(join(root, "score.txt"))).toBe(false);
    expect(existsSync(join(treeOf(r.runId), "mine.txt"))).toBe(false);
    expect(await readFile(join(runDir(r.runId), "result.patch"), "utf8")).toMatch(/score\.txt/);
  });

  it("worktree mode: a resume that dies hard leaves no result.patch, and status says it will be rebuilt", async () => {
    const first = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    const patch = join(runDir(first.runId), "result.patch");
    expect(existsSync(patch)).toBe(true);
    let during: { patch: boolean; state: string; status: string } | undefined;
    const dies: Agent = {
      name: "dies",
      async run() {
        // what a second Ctrl-C leaves behind: the sync handler runs, then the process is gone
        abandonActiveRunSync();
        const s = await readStatus(runDir(first.runId));
        during = { patch: existsSync(patch), state: s.state, status: (await statusText(root, first.runId)).text };
        return { ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: 1, error: "killed" };
      },
    };
    await resumeLoop(root, first.runId, opts({ reviewer: dies }));
    expect(during?.patch).toBe(false);
    expect(during?.state).toBe("interrupted");
    expect(during?.status).toMatch(/patch: not written yet; it is rebuilt from the worktree/);
    expect(during?.status).not.toContain(patch);
    // the resume itself still ends by writing a current patch
    expect(existsSync(patch)).toBe(true);
  });

  it("worktree mode: once the run exists, a hard exit keeps its worktree", async () => {
    const r = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    removeLiveWorktreesSync();
    expect(existsSync(join(treeOf(r.runId), "score.txt"))).toBe(true);
    expect(await git("worktree", "list")).toContain(r.runId);
  });

  it("worktree mode: an agent that switches the worktree to a branch stops the run with the way back", async () => {
    const switcher: Agent = {
      name: "switcher",
      async run(task: AgentTask) {
        await execa("git", ["switch", "-q", "-c", "agent-branch"], { cwd: task.cwd });
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ planner: [{ output: PLAN }], implementer: switcher });
    expect(r.exitCode).toBe(3);
    expect(r.status.reason).toContain(`implementer switched the run's worktree ${treeOf(r.runId)} to branch agent-branch`);
    expect(r.status.reason).toContain(`git -C ${JSON.stringify(treeOf(r.runId))} checkout --detach ${head}`);
    // the way back works; the branch the agent made is the user's to keep or delete, pairloop leaves it
    await execa("git", ["checkout", "-q", "--detach", head], { cwd: treeOf(r.runId) });
    await git("branch", "-q", "-D", "agent-branch");
  });

  it("worktree mode: rules come from the project, not the worktree's copy", async () => {
    await mkdir(join(root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, ".pairloop", "rules", "implementer.md"), "committed rule\n");
    await git("add", ".pairloop/rules/implementer.md");
    await git("commit", "-q", "-m", "rules");
    head = await git("rev-parse", "HEAD");
    branches = await git("for-each-ref", "refs/heads", "refs/tags");
    // the project's rule changes after the worktree was made, so the two copies differ
    const planner: Agent = {
      name: "planner",
      async run(task: AgentTask) {
        await writeFile(join(root, ".pairloop", "rules", "implementer.md"), "project rule\n");
        return new FakeAgent([{ output: PLAN }]).run(task);
      },
    };
    let seen = "";
    const implementer: Agent = {
      name: "reads-rules",
      async run(task: AgentTask) {
        seen = task.systemText ?? "";
        await writeFile(join(task.cwd, "score.txt"), "3 0\n");
        return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 };
      },
    };
    const r = await run({ ...happy, planner, implementer });
    expect(r.exitCode).toBe(0);
    expect(await readFile(join(treeOf(r.runId), ".pairloop", "rules", "implementer.md"), "utf8")).toBe("committed rule\n");
    await git("checkout", "--", ".pairloop/rules/implementer.md");
    expect(seen).toContain("project rule");
    expect(seen).not.toContain("committed rule");
  });

  it("worktree mode: resume of a run whose worktree was deleted is refused with the discard hint", async () => {
    const first = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    await rm(treeOf(first.runId), { recursive: true, force: true });
    await expect(resumeLoop(root, first.runId, opts({ reviewer: [review("accept")] }))).rejects.toThrow(
      `the worktree for ${first.runId} is gone; discard the run`,
    );
    expect((await readStatus(runDir(first.runId))).state).toBe("stopped");
  });

  it("worktree mode: restore puts a snapshot back in the run's worktree, never in the project", async () => {
    await writeFile(join(root, "score.txt"), "mine\n");
    const r = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    const res = await restoreRun(root, r.runId, "start");
    expect(res).toMatchObject({ ok: true });
    expect(res.message).toContain(treeOf(r.runId));
    expect(await readFile(join(treeOf(r.runId), "score.txt"), "utf8")).toBe("mine\n");
    expect(await readFile(join(root, "score.txt"), "utf8")).toBe("mine\n");
    await rm(join(root, "score.txt"));
  });

  it("worktree mode: restore round 1 of two, then apply: the project gets round 1", async () => {
    const mustFix = { id: "R1.1", severity: "must_fix", title: "one test fails", where: "score.txt:1", problem: "p", why: "w", fix: "f", check: "node check.mjs" };
    const r = await run({
      planner: [{ output: PLAN }],
      implementer: [score(3, 1), score(2, 0)],
      reviewer: [{ output: JSON.stringify({ verdict: "fix", summary: "fix it", findings: [mustFix] }) }, review("accept")],
    });
    expect(r.exitCode).toBe(0);
    expect(r.status.rounds?.map((x) => x.round)).toEqual([1, 2]);
    const patch = join(runDir(r.runId), "result.patch");
    expect(existsSync(patch)).toBe(true);
    const res = await restoreRun(root, r.runId, "1");
    expect(res).toMatchObject({ ok: true });
    expect(await readFile(join(treeOf(r.runId), "score.txt"), "utf8")).toBe("3 1\n");
    // the patch written at the end no longer matches the worktree, so it goes
    expect(existsSync(patch)).toBe(false);
    const applied = await applyRun(root, r.runId);
    expect(applied.code).toBe(0);
    expect(await readFile(join(root, "score.txt"), "utf8")).toBe("3 1\n");
    expect((await readStatus(runDir(r.runId))).state).toBe("applied");
    await rm(join(root, "score.txt"));
  });

  it("worktree mode: a run in the project's own tree warns once when kept worktrees exist", async () => {
    const kept = await run({ planner: [{ output: PLAN }], implementer: [score(3, 0)], reviewer: [review("ask_human")] });
    expect(kept.exitCode).toBe(3);
    logs = [];
    const own = await run(happy, { worktree: false });
    expect(own.exitCode).toBe(0);
    const warned = logs.filter((l) => l.includes("kept worktree"));
    expect(warned).toEqual(["warning: 1 kept worktree under .pairloop/worktrees; if your test runner scans dot-folders, exclude .pairloop (docs/worktrees.md)"]);
    // a worktree run doesn't say it: its own tree is not where the user's runner looks
    logs = [];
    await run(happy);
    expect(logs.filter((l) => l.includes("kept worktree"))).toEqual([]);
    await rm(join(root, "score.txt"), { force: true });
  });

  it("worktree mode: a linked node_modules never enters a snapshot or result.patch", async () => {
    await writeFile(join(root, ".gitignore"), "node_modules/\n");
    await git("add", ".gitignore");
    await git("commit", "-q", "-m", "ignore");
    head = await git("rev-parse", "HEAD");
    branches = await git("for-each-ref", "refs/heads", "refs/tags");
    await mkdir(join(root, "node_modules", "dep"), { recursive: true });
    await writeFile(join(root, "node_modules", "dep", "index.js"), "module.exports = 1;\n");
    await config(["worktree: { link: [node_modules] }"]);
    const r = await run(happy);
    expect(r.exitCode).toBe(0);
    expect(r.status.links).toEqual(["node_modules"]);
    expect((await readStatus(runDir(r.runId))).links).toEqual(["node_modules"]);
    for (const ref of Object.values(r.status.snapshots)) {
      expect(await git("ls-tree", "-r", "--name-only", ref)).not.toMatch(/node_modules/);
    }
    const patch = await readFile(join(runDir(r.runId), "result.patch"), "utf8");
    expect(patch).toMatch(/score\.txt/);
    expect(patch).not.toMatch(/node_modules/);
  });

  it("worktree mode: worktree.default true runs in a worktree without the option", async () => {
    await config(["worktree: { default: true }"]);
    const r = await runLoop(root, "make the tests pass", { agents: agents(happy), log: (m) => logs.push(m) });
    expect(r.status.worktree).toBe(treeOf(r.runId));
    expect(existsSync(join(root, "score.txt"))).toBe(false);
  });

  it("worktree mode: a failing setup leaves no worktree, run folder or lock", async () => {
    await config([`worktree: { setup: 'node -e "process.exit(4)"' }`]);
    await expect(run(happy)).rejects.toThrow(/worktree.setup exited with 4/);
    expect(await readdir(join(root, ".pairloop", "worktrees")).catch(() => [])).toEqual([]);
    expect(existsSync(join(root, ".pairloop", "runs"))).toBe(false);
  });
});
