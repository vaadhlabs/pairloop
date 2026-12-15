import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentResult, AgentTask } from "../../src/agents/types.js";
import type { RoleName } from "../../src/config/schema.js";
import { resumeLoop, runLoop, type LoopOptions } from "../../src/loop/orchestrator.js";
import { runLogPath } from "../../src/commands/common.js";
import { statusText } from "../../src/commands/status.js";
import { readStatus } from "../../src/run/store.js";
import { unusedRunId } from "../../src/run/workspace-run.js";
import { readWorkspace, type Workspace } from "../../src/workspace/file.js";
import { makeRepo } from "../helpers/repo.js";
import { runHint } from "../helpers/workspace.js";

const CHECK = `import { readFileSync } from "node:fs";
let p = 0, f = 1;
try { [p, f] = readFileSync("score.txt", "utf8").trim().split(/\\s+/).map(Number); } catch {}
console.log(\`Tests: \${p} passed, \${f} failed\`);
process.exit(f > 0 ? 1 : 0);
`;
const PLAN = `## Goal\nMake the change.\n\n## Files\n- \`api/a.txt\`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- \`node check.mjs\`\n\n## Difficulty\neasy\n`;
const review = (verdict: string, findings: unknown[] = []): FakeStep => ({ output: JSON.stringify({ verdict, summary: `reviewer said ${verdict}`, findings }) });
const ok = (): AgentResult => ({ ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 });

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

const ROLES_YAML = [
  "version: 1",
  "roles:",
  "  planner: { agent: claude-code }",
  "  implementer: { agent: codex }",
  "  reviewer: { agent: claude-code }",
  "  escalation: none",
];

// ---- a workspace of member repos -------------------------------------------------------------------

describe("workspace runs", () => {
  let folder: string;
  let logs: string[];
  const repos: Record<string, { head: string; branches: string }> = {};
  const gitIn = async (dir: string, ...a: string[]) => (await execa("git", a, { cwd: dir })).stdout.trim();

  async function member(name: string): Promise<string> {
    const dir = join(folder, name);
    await mkdir(dir);
    await gitIn(dir, "init", "-q", "-b", "main");
    await gitIn(dir, "config", "user.name", "Pairloop Test");
    await gitIn(dir, "config", "user.email", "pairloop@example.com");
    await gitIn(dir, "config", "commit.gpgsign", "false");
    await writeFile(join(dir, "README.md"), `# ${name}\n`);
    await gitIn(dir, "add", "-A");
    await gitIn(dir, "commit", "-q", "-m", "initial");
    return dir;
  }

  /** `<stem>.code-workspace` listing `names`, with a workspace config holding `extra` lines. */
  async function workspace(names: string[], extra: string[] = [], stem = "shop"): Promise<Workspace> {
    const file = join(folder, `${stem}.code-workspace`);
    await writeFile(file, JSON.stringify({ folders: names.map((path) => ({ path })) }, null, "\t"));
    const ws = await readWorkspace(file);
    await mkdir(ws.stateDir, { recursive: true });
    await writeFile(join(ws.stateDir, "config.yaml"), [...ROLES_YAML, "loop: { max_fix_rounds: 2, difficulty_gate: true, verify_findings: true }", ...extra, ""].join("\n"));
    return ws;
  }

  beforeEach(async () => {
    folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-ws-")));
    logs = [];
    for (const n of ["api", "web", "docs"]) {
      const dir = await member(n);
      repos[n] = { head: await gitIn(dir, "rev-parse", "HEAD"), branches: await gitIn(dir, "for-each-ref", "refs/heads", "refs/tags") };
    }
  });

  afterEach(async () => {
    // a workspace run never commits, moves a branch or stages anything in a member, and never locks a member
    for (const [n, r] of Object.entries(repos)) {
      const dir = join(folder, n);
      expect(await gitIn(dir, "rev-parse", "HEAD")).toBe(r.head);
      expect(await gitIn(dir, "for-each-ref", "refs/heads", "refs/tags")).toBe(r.branches);
      expect(existsSync(join(dir, ".pairloop"))).toBe(false);
    }
    await rm(folder, { recursive: true, force: true });
  });

  const opts = (ws: Workspace, s: Script, more: Partial<LoopOptions> = {}): LoopOptions => ({ agents: agents(s), log: (m) => logs.push(m), workspace: ws, ...more });
  const run = (ws: Workspace, s: Script, more: Partial<LoopOptions> = {}) => runLoop(ws.folder, "change two repos", opts(ws, s, more));
  const writes = (files: Record<string, string>): FakeStep => ({ write: files });
  const treesOf = (ws: Workspace, id: string) => join(ws.stateDir, "worktrees", id);
  const runDirOf = (ws: Workspace, id: string) => join(ws.stateDir, "runs", id);

  it("ws run: agents work in a folder holding only the member worktrees", async () => {
    const ws = await workspace(["api", "web"]);
    const seen: Array<{ role: string; cwd: string; entries: string[] }> = [];
    const watcher = (role: RoleName, step: FakeStep): Agent => {
      const fake = new FakeAgent([step]);
      return {
        name: `watch-${role}`,
        async run(task: AgentTask) {
          seen.push({ role, cwd: task.cwd, entries: (await readdir(task.cwd)).sort() });
          return fake.run(task);
        },
      };
    };
    const r = await run(ws, {
      planner: watcher("planner", { output: PLAN }),
      implementer: watcher("implementer", writes({ "api/a.txt": "a\n" })),
      reviewer: watcher("reviewer", review("accept")),
    });
    expect(r.exitCode).toBe(0);
    const trees = treesOf(ws, r.runId);
    expect(seen.map((s) => s.role)).toEqual(["planner", "implementer", "reviewer"]);
    for (const s of seen) {
      expect(s.cwd).toBe(trees);
      expect(s.entries).toEqual(["api", "web"]);
    }
    // the run folder holds the run's files; the agents' folder still holds only the members
    expect((await readdir(trees)).sort()).toEqual(["api", "web"]);
    const status = await readStatus(runDirOf(ws, r.runId));
    expect(status.workspace).toBe(ws.file);
    expect(status.members?.map((m) => [m.name, m.repo, m.worktree])).toEqual([
      ["api", join(folder, "api"), join(trees, "api")],
      ["web", join(folder, "web"), join(trees, "web")],
    ]);
    // each member tree is a detached worktree of that member's HEAD
    expect(await gitIn(join(trees, "api"), "rev-parse", "HEAD")).toBe(repos.api!.head);
    expect(await gitIn(join(trees, "web"), "rev-parse", "HEAD")).toBe(repos.web!.head);
    // the lock is gone once the run ends, and the run's files live in the state folder
    expect(await readdir(join(ws.stateDir, "locks")).catch(() => [])).toEqual([]);
    expect(existsSync(join(runDirOf(ws, r.runId), "plan.md"))).toBe(true);
    // status shows the members
    const text = (await statusText(ws.folder, r.runId, ws)).text;
    expect(text).toContain(`member api: ${join(trees, "api")}`);
    expect(text).toContain(`member web: ${join(trees, "web")}`);
  });

  it("ws run: edits in two members end as two patches that apply to each repo with git apply --check", async () => {
    const ws = await workspace(["api", "web", "docs"]);
    const r = await run(ws, {
      planner: [{ output: PLAN }],
      implementer: [writes({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" })],
      reviewer: [review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const dir = runDirOf(ws, r.runId);
    const files = (await readdir(dir)).filter((n) => n.endsWith(".patch")).sort();
    expect(files).toEqual(["result-api.patch", "result-web.patch"]);
    expect(await readFile(join(dir, "result-api.patch"), "utf8")).toMatch(/^diff --git a\/a\.txt b\/a\.txt/m);
    expect(await readFile(join(dir, "result-web.patch"), "utf8")).toMatch(/^diff --git a\/src\/w\.txt b\/src\/w\.txt/m);
    await execa("git", ["apply", "--check", join(dir, "result-api.patch")], { cwd: join(folder, "api") });
    await execa("git", ["apply", "--check", join(dir, "result-web.patch")], { cwd: join(folder, "web") });
    const text = logs.join("\n");
    expect(text).toContain(`Patch for api: ${join(dir, "result-api.patch")}`);
    expect(text).toContain(`Patch for web: ${join(dir, "result-web.patch")}`);
    expect(text).not.toContain("Patch for docs");
  });

  it("ws run: a member with uncommitted and staged changes has them carried; its index and HEAD unchanged", async () => {
    const api = join(folder, "api");
    await writeFile(join(api, "README.md"), "# api\n\nedited\n");
    await writeFile(join(api, "staged.txt"), "staged\n");
    await gitIn(api, "add", "staged.txt");
    await writeFile(join(api, "loose.txt"), "untracked\n");
    const index = await gitIn(api, "ls-files", "-s", "--debug");
    const status = await gitIn(api, "status", "--porcelain");
    const ws = await workspace(["api", "web"]);
    const r = await run(ws, { planner: [{ output: PLAN }], implementer: [writes({ "api/a.txt": "a\n" })], reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    const tree = join(treesOf(ws, r.runId), "api");
    expect(await readFile(join(tree, "README.md"), "utf8")).toBe("# api\n\nedited\n");
    expect(await readFile(join(tree, "staged.txt"), "utf8")).toBe("staged\n");
    expect(await readFile(join(tree, "loose.txt"), "utf8")).toBe("untracked\n");
    expect(await gitIn(api, "ls-files", "-s", "--debug")).toBe(index);
    expect(await gitIn(api, "status", "--porcelain")).toBe(status);
    // the patch holds only the run's own change, not the carried ones
    const patch = await readFile(join(runDirOf(ws, r.runId), "result-api.patch"), "utf8");
    expect(patch).toMatch(/a\/a\.txt/);
    expect(patch).not.toMatch(/staged\.txt|loose\.txt|README/);
    await gitIn(api, "reset", "-q", "--", "staged.txt");
  });

  it("ws run: a member whose setup fails removes the trees already made and names the member", async () => {
    const ws = await workspace(["api", "web"], ["worktree:", "  members:", '    web: { setup: "echo broken setup; exit 3" }']);
    const id = "20261211-000000-beef";
    await expect(run(ws, {}, { runId: id })).rejects.toThrow(/^web: worktree\.setup exited with 3:\nbroken setup/);
    expect(existsSync(treesOf(ws, id))).toBe(false);
    expect(existsSync(runDirOf(ws, id))).toBe(false);
    for (const n of ["api", "web"]) expect(await gitIn(join(folder, n), "worktree", "list")).not.toContain(id);
    expect(await readdir(join(ws.stateDir, "locks")).catch(() => [])).toEqual([]);
  });

  it("ws run: a start that fails after a member's snapshot leaves no snapshot refs in any member", async () => {
    const ws = await workspace(["api", "web"]);
    const id = "20261211-000000-cafe";
    // a ref at refs/pairloop/<id> itself makes web's refs/pairloop/<id>/start impossible to create
    await gitIn(join(folder, "web"), "update-ref", `refs/pairloop/${id}`, "HEAD");
    await expect(run(ws, {}, { runId: id })).rejects.toThrow();
    expect(await gitIn(join(folder, "api"), "for-each-ref", `refs/pairloop/${id}/`)).toBe("");
    expect(existsSync(treesOf(ws, id))).toBe(false);
    expect(existsSync(runDirOf(ws, id))).toBe(false);
    for (const n of ["api", "web"]) expect(await gitIn(join(folder, n), "worktree", "list")).not.toContain(id);
    await gitIn(join(folder, "web"), "update-ref", "-d", `refs/pairloop/${id}`);
  });

  it("ws run: an id whose snapshots already exist in a member is refused when fixed and redrawn otherwise", async () => {
    const ws = await workspace(["api", "web"]);
    const id = "20261211-000000-dead";
    await gitIn(join(folder, "web"), "update-ref", `refs/pairloop/${id}/start`, "HEAD");
    await expect(run(ws, {}, { runId: id })).rejects.toThrow(`run id ${id} already has snapshots in web; use another id`);
    expect(existsSync(treesOf(ws, id))).toBe(false);
    const fresh = await unusedRunId(ws, id, false);
    expect(fresh).not.toBe(id);
    expect(await unusedRunId(ws, fresh, true)).toBe(fresh);
    await gitIn(join(folder, "web"), "update-ref", "-d", `refs/pairloop/${id}/start`);
  });

  it("ws run: an agent commit in any member stops the run naming the member", async () => {
    const ws = await workspace(["api", "web"]);
    const committer: Agent = {
      name: "committer",
      async run(task: AgentTask) {
        const web = join(task.cwd, "web");
        await writeFile(join(web, "w.txt"), "w\n");
        const g = (...a: string[]) => execa("git", ["-c", "user.name=a", "-c", "user.email=a@b", ...a], { cwd: web });
        await g("add", "w.txt");
        await g("commit", "-q", "-m", "agent work");
        return ok();
      },
    };
    const r = await run(ws, { planner: [{ output: PLAN }], implementer: committer });
    expect(r.exitCode).toBe(3);
    expect(r.status.reason).toMatch(/^implementer made a commit \(\w+ agent work\) in web's worktree /);
    expect(r.status.reason).toContain(join(treesOf(ws, r.runId), "web"));
  });

  it("ws run: resume continues in the same trees", async () => {
    const ws = await workspace(["api", "web"]);
    const first = await run(ws, { planner: [{ output: PLAN }], implementer: [writes({ "api/a.txt": "a\n" })], reviewer: [review("ask_human")] });
    expect(first.exitCode).toBe(3);
    const trees = first.status.members!.map((m) => m.worktree);
    const r = await resumeLoop(ws.folder, first.runId, opts(ws, { reviewer: [review("accept")] }));
    expect(r.exitCode).toBe(0);
    expect(r.status.members!.map((m) => m.worktree)).toEqual(trees);
    expect(await readFile(join(treesOf(ws, r.runId), "api", "a.txt"), "utf8")).toBe("a\n");
    expect(await readFile(join(runDirOf(ws, r.runId), "result-api.patch"), "utf8")).toMatch(/a\.txt/);
    // a resume of a workspace run needs its workspace, and one from another workspace is refused
    const other = await workspace(["api"], [], "other");
    await expect(resumeLoop(other.folder, first.runId, opts(other, {}))).rejects.toThrow(/no run named/);
  });

  it("ws run: resume refuses a run whose status names another workspace file", async () => {
    const ws = await workspace(["api", "web"]);
    const first = await run(ws, { planner: [{ output: PLAN }], implementer: [writes({ "api/a.txt": "a\n" })], reviewer: [review("ask_human")] });
    expect(first.exitCode).toBe(3);
    const file = join(runDirOf(ws, first.runId), "status.json");
    const s = JSON.parse(await readFile(file, "utf8"));
    await writeFile(file, JSON.stringify({ ...s, workspace: join(folder, "elsewhere.code-workspace") }));
    await expect(resumeLoop(ws.folder, first.runId, opts(ws, {}))).rejects.toThrow(`run ${first.runId} is not a run of ${ws.file}`);
  });

  it("ws run: resume refuses a run whose members no longer match the workspace", async () => {
    const ws = await workspace(["api", "web"]);
    const first = await run(ws, { planner: [{ output: PLAN }], implementer: [writes({ "api/a.txt": "a\n" })], reviewer: [review("ask_human")] });
    expect(first.exitCode).toBe(3);
    // the user renamed a member in the workspace file after the run stopped
    const renamed = { ...ws, members: ws.members.map((m) => (m.name === "web" ? { ...m, name: "site" } : m)) };
    await expect(resumeLoop(ws.folder, first.runId, opts(renamed, {}))).rejects.toThrow(/web is no longer a member/);
  });

  it("ws run: two workspace files in one folder keep separate runs, locks and trees at once", async () => {
    const a = await workspace(["api", "web"], ["parallel: { max: 1 }"], "shop");
    const b = await workspace(["api", "docs"], ["parallel: { max: 1 }"], "blog");
    const locksSeen: string[][] = [];
    let release!: () => void;
    const both = new Promise<void>((res) => (release = res));
    let waiting = 0;
    const meet = (file: string): Agent => ({
      name: "meet",
      async run(task: AgentTask) {
        await writeFile(join(task.cwd, file), "x\n");
        // both runs are inside their implementer at the same time
        if (++waiting === 2) release();
        await both;
        locksSeen.push([...(await readdir(join(a.stateDir, "locks"))), ...(await readdir(join(b.stateDir, "locks")))]);
        return ok();
      },
    });
    const [ra, rb] = await Promise.all([
      run(a, { planner: [{ output: PLAN }], implementer: meet("api/one.txt"), reviewer: [review("accept")] }),
      run(b, { planner: [{ output: PLAN }], implementer: meet("api/two.txt"), reviewer: [review("accept")] }),
    ]);
    expect([ra.exitCode, rb.exitCode]).toEqual([0, 0]);
    expect(locksSeen[0]!.sort()).toEqual([ra.runId, rb.runId].sort());
    expect(existsSync(join(treesOf(a, ra.runId), "api", "one.txt"))).toBe(true);
    expect(existsSync(join(treesOf(a, ra.runId), "api", "two.txt"))).toBe(false);
    expect(existsSync(join(treesOf(b, rb.runId), "api", "two.txt"))).toBe(true);
    expect(existsSync(join(runDirOf(a, ra.runId), "result-api.patch"))).toBe(true);
    expect(existsSync(join(runDirOf(b, rb.runId), "result-api.patch"))).toBe(true);
    expect(existsSync(runDirOf(a, rb.runId))).toBe(false);
  });

  it("ws run: the reviewer's diff has one heading per changed member", async () => {
    const ws = await workspace(["api", "web", "docs"]);
    const r = await run(ws, {
      planner: [{ output: PLAN }],
      implementer: [writes({ "web/w.txt": "w\n", "api/a.txt": "a\n" })],
      reviewer: [review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const prompt = await readFile(join(runDirOf(ws, r.runId), "review-prompt-1.md"), "utf8");
    expect(prompt.match(/^### api$/gm)).toHaveLength(1);
    expect(prompt.match(/^### web$/gm)).toHaveLength(1);
    expect(prompt).not.toMatch(/^### docs$/m);
    // folder order, and paths that start with the member name, as the agents see them
    expect(prompt.indexOf("### api")).toBeLessThan(prompt.indexOf("### web"));
    expect(prompt).toContain("diff --git a/api/a.txt b/api/a.txt");
    expect(prompt).toContain("diff --git a/web/w.txt b/web/w.txt");
  });

  it("ws run: rules come from the personal, workspace and member levels in order", async () => {
    const ws = await workspace(["api", "web"]);
    await mkdir(join(ws.stateDir, "rules"), { recursive: true });
    await writeFile(join(ws.stateDir, "rules", "shared.md"), "workspace rule\n");
    await mkdir(join(folder, "web", ".pairloop", "rules"), { recursive: true });
    await writeFile(join(folder, "web", ".pairloop", "rules", "implementer.md"), "web rule\n");
    let system = "";
    const implementer: Agent = {
      name: "rules",
      async run(task: AgentTask) {
        system = task.systemText;
        await writeFile(join(task.cwd, "api", "a.txt"), "a\n");
        return ok();
      },
    };
    const r = await run(ws, { planner: [{ output: PLAN }], implementer, reviewer: [review("accept")] });
    expect(r.exitCode).toBe(0);
    expect(system).toBe("## Workspace rules\n\nworkspace rule\n\n## Rules for web\n\nweb rule");
    await rm(join(folder, "web", ".pairloop"), { recursive: true });
  });

  it("ws run: a file left at the top of the working folder is named in one warning per edit step and the reviewer is told", async () => {
    const ws = await workspace(["api", "web"]);
    // a member rule that leads out of its repo is skipped with one warning for the run, never read
    const outside = await mkdtemp(join(tmpdir(), "pairloop-ws-out-"));
    await writeFile(join(outside, "shared.md"), "OUTSIDE RULE\n");
    await mkdir(join(folder, "api", ".pairloop", "rules"), { recursive: true });
    await symlink(join(outside, "shared.md"), join(folder, "api", ".pairloop", "rules", "shared.md"));
    const systems: string[] = [];
    const seeRules = (inner: Agent): Agent => ({ name: inner.name, run: (t) => (systems.push(t.systemText), inner.run(t)) });
    const r = await run(ws, {
      planner: seeRules(new FakeAgent([{ output: PLAN }])),
      implementer: seeRules(new FakeAgent([writes({ "api/a.txt": "a\n", "notes.txt": "lost\n" })])),
      reviewer: [review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const trees = treesOf(ws, r.runId);
    const strays = logs.filter((l) => l.includes("in no repo"));
    expect(strays).toEqual([`warning: notes.txt at the top of ${trees} is in no repo, so no patch carries it`]);
    const prompt = await readFile(join(runDirOf(ws, r.runId), "review-prompt-1.md"), "utf8");
    expect(prompt).toContain("## Files outside every repo\n\nThese sit at the top of the working folder, outside every repo: `notes.txt`.");
    expect(prompt).toContain("The working folder holds one folder per repo: `api`, `web`.");
    // the patch for api has only api's file; nothing carries notes.txt
    expect(await readFile(join(runDirOf(ws, r.runId), "result-api.patch"), "utf8")).not.toContain("notes.txt");
    expect(logs.filter((l) => l.includes("resolves outside"))).toHaveLength(1);
    for (const sys of systems) expect(sys).not.toContain("OUTSIDE RULE");
    await rm(join(folder, "api", ".pairloop"), { recursive: true });
    await rm(outside, { recursive: true, force: true });
  });

  it("ws run: a fix that changes only one member is not stuck; one that changes no member is", async () => {
    // fail.mjs fails in both members, so each round's must-fix stands
    for (const n of ["api", "web"]) await writeFile(join(folder, n, "fail.mjs"), "process.exit(1);\n");
    const ws = await workspace(["api", "web"], ['verify: { allow: ["node fail.mjs"] }']);
    const must = (id: string, title: string, where: string) => ({ id, severity: "must_fix", title, where, problem: "p", why: "w", fix: "f", check: "node fail.mjs" });
    const r = await run(ws, {
      planner: [{ output: PLAN }],
      implementer: [writes({ "api/a.txt": "a\n" }), writes({ "web/w.txt": "w\n" }), writes({ "api/b.txt": "b\n" })],
      reviewer: [
        review("fix", [must("R1.1", "First problem", "api/a.txt:1")]),
        review("fix", [must("R2.1", "Second problem", "web/w.txt:1")]),
        review("accept"),
      ],
    });
    expect(r.exitCode).toBe(0);
    expect(logs.join("\n")).not.toMatch(/stuck|\[escalate\]/);
    expect(r.status.rounds?.map((x) => x.label)).toEqual(["build", "fix-1", "fix-2"]);

    // the same, but the fix changes nothing in any member: stuck, and with no escalation agent the run stops
    const stuck = await run(ws, {
      planner: [{ output: PLAN }],
      implementer: [writes({ "api/a.txt": "a\n" }), { write: {} }],
      reviewer: [review("fix", [must("R1.1", "First problem", "api/a.txt:1")])],
      escalation: null,
    });
    expect(stuck.exitCode).not.toBe(0);
    expect(stuck.status.reason ?? "").toMatch(/stuck: no change/);
    for (const n of ["api", "web"]) await rm(join(folder, n, "fail.mjs"));
  });

  it("ws run: each member's tests run in its tree; a failing member turns an accept into a fix whose check runs there", async () => {
    await writeFile(join(folder, "api", "check.mjs"), CHECK);
    const ws = await workspace(["api", "web"], ["tests:", "  baseline: false", "  members:", '    api: "node check.mjs"', 'verify: { allow: ["node check.mjs"] }']);
    const r = await run(ws, {
      planner: [{ output: PLAN.replace("api/a.txt", "api/score.txt") }],
      implementer: [writes({ "api/score.txt": "2 1\n" }), writes({ "api/score.txt": "3 0\n" })],
      reviewer: [review("accept"), review("accept")],
    });
    expect(r.exitCode).toBe(0);
    const dir = runDirOf(ws, r.runId);
    expect(logs).toContain("[test] web: no .pairloop/config.yaml; no tests for it");
    expect(logs.filter((l) => l.startsWith("[test] api: node check.mjs; web: no test command"))).toHaveLength(2);
    // round 1: api fails; the accept becomes a fix that names api and checks it there
    const status = await readStatus(dir);
    expect(status.rounds?.map((x) => x.tests)).toEqual([
      { ran: true, exitCode: 1, passed: 2, failed: 1, timedOut: false, members: [{ name: "api", command: "node check.mjs", exitCode: 1, passed: 2, failed: 1, timedOut: false }] },
      { ran: true, exitCode: 0, passed: 3, failed: 0, timedOut: false, members: [{ name: "api", command: "node check.mjs", exitCode: 0, passed: 3, failed: 0, timedOut: false }] },
    ]);
    expect(await readFile(join(dir, "tests-1-api.txt"), "utf8")).toBe("Tests: 2 passed, 1 failed");
    expect(existsSync(join(dir, "tests-1-web.txt"))).toBe(false);
    const red = JSON.parse(await readFile(join(dir, "findings-1.json"), "utf8"));
    expect(red.verdict).toBe("fix");
    expect(red.findings[0]).toMatchObject({ title: "Tests fail", check: "api: node check.mjs" });
    expect(red.findings[0].problem).toMatch(/^Tests fail in api\./);
    const reviewPrompt = await readFile(join(dir, "review-prompt-1.md"), "utf8");
    expect(reviewPrompt).toContain("- api: `node check.mjs`, passed: 2, failed: 1, exit code: 1, timed out: false");
    expect(reviewPrompt).toContain("### api\n\nTests: 2 passed, 1 failed");
    expect(await readFile(join(dir, "fix-prompt-1.md"), "utf8")).toContain("Tests fail in api.");
    await rm(join(folder, "api", "check.mjs"));
  });

  it("ws run: a failed step names its cause, its saved output and the resume command with the workspace", async () => {
    const ws = await workspace(["api", "web"], [], "my shop");
    const r = await run(ws, { planner: [{ output: PLAN }], implementer: [{ exitCode: 2, stderr: "out of tokens" }] });
    expect(r.status).toMatchObject({ state: "error", step: "build" });
    const lines = logs.join("\n").split("\n");
    const at = lines.findIndex((l) => l.startsWith("Error during build: "));
    expect(lines.slice(at, at + 3)).toEqual([
      "Error during build: implementer failed: exited with code 2",
      "out of tokens",
      `see "${join(runDirOf(ws, r.runId), "build-1.out.txt")}"`,
    ]);
    // the resume line comes last, after the lines that say where the worktrees are
    expect(lines.at(-1)).toBe(`Fix the cause, then pairloop resume ${r.runId} --workspace "${ws.file}" runs build again.`);
    expect(lines.filter((l) => l.includes(`apply ${r.runId}`))).toEqual([]);
  });

  // the workspace file's name has a space, so every hint has to quote it to be pasted as printed
  it("ws run: the interrupted and resume hints name the workspace and run as printed from a folder outside it", async () => {
    const ws = await workspace(["api", "web"], [], "my shop");
    const flag = `--workspace "${ws.file}"`;
    const ac = new AbortController();
    const half = new FakeAgent([writes({ "api/half.txt": "x\n" })]);
    const implementer: Agent = {
      name: "fake",
      run: async (task) => {
        const res = await half.run(task);
        ac.abort();
        return { ...res, ok: false, error: "aborted" };
      },
    };
    const first = await run(ws, { planner: [{ output: PLAN }], implementer }, { signal: ac.signal });
    expect(first.status).toMatchObject({ state: "interrupted", step: "build" });
    const interrupted = logs.find((l) => l.startsWith("Interrupted during build"))!;
    expect(interrupted).toBe(`Interrupted during build; pairloop resume ${first.runId} ${flag} continues from there.`);

    // the error line names the log the run really wrote, in the workspace's state folder
    expect(runLogPath(first.runId, ws)).toBe(join(runDirOf(ws, first.runId), "log.jsonl"));
    expect(existsSync(runLogPath(first.runId, ws))).toBe(true);
    expect(runLogPath(first.runId)).toBe(`.pairloop/runs/${first.runId}/log.jsonl`);

    const script = join(folder, "script.json");
    await writeFile(script, JSON.stringify({ implementer: [writes({ "api/a.txt": "a\n" })], reviewer: [review("accept")] }));
    const resumed = await runHint(interrupted, { PAIRLOOP_FAKE_SCRIPT: script });
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(`Run ${first.runId} accepted`);
    const restart = resumed.stdout.split("\n").find((l) => l.startsWith("Retrying build."))!;
    expect(restart).toBe(`Retrying build. Your files from the failed attempt are saved; to get them back: pairloop restore ${first.runId} before-resume ${flag}`);
    const restored = await runHint(restart);
    expect(restored.exitCode, restored.stderr).toBe(0);
    expect(restored.stdout).toContain(`restored before-resume of run ${first.runId}`);
    expect(await readFile(join(treesOf(ws, first.runId), "api", "half.txt"), "utf8")).toBe("x\n");

    // the end lines' discard works the same way
    const end = resumed.stdout.split("\n").find((l) => l.includes(" discard "))!;
    const dropped = await runHint(end.slice(end.indexOf("pairloop discard")));
    expect(dropped.exitCode, dropped.stderr).toBe(0);
    expect(existsSync(treesOf(ws, first.runId))).toBe(false);
  });

  it("ws run: the tests before any change run in each member that has a command; one that can't run stops the run and is named", async () => {
    await writeFile(join(folder, "api", "check.mjs"), 'console.log("sh: vitest: command not found"); process.exit(127);\n');
    const ws = await workspace(["api", "web"], ["tests:", "  members:", '    api: "node check.mjs"']);
    const r = await run(ws, { planner: [], implementer: [], reviewer: [] });
    expect(r.exitCode).toBe(3);
    const dir = runDirOf(ws, r.runId);
    expect(await readFile(join(dir, "tests-0-api.txt"), "utf8")).toBe("sh: vitest: command not found");
    expect(existsSync(join(dir, "tests-0-web.txt"))).toBe(false);
    expect(r.status.baseline).toEqual({
      ran: true, exitCode: 127, passed: null, failed: null, timedOut: false,
      members: [{ name: "api", command: "node check.mjs", exitCode: 127, passed: null, failed: null, timedOut: false, environment: true }],
    });
    expect(logs).toContain("[test] before any change: api: node check.mjs");
    expect(logs.find((l) => l.startsWith("[test] before any change: failed in "))).toMatch(/: api \(exit 127, see .*tests-0-api\.txt"?\)$/);
    expect(logs).toContain("api: `node check.mjs` exited with code 127\nsh: vitest: command not found");
    // installing by hand in a run's worktree is no help: the hint is the setting that does it for every run
    expect(logs).toContain("the worktree has no dependencies installed: set worktree.setup (e.g. pnpm install --frozen-lockfile) or worktree.link (in api)");
    // nothing was changed, so the member worktrees go and no patch is written
    expect(existsSync(treesOf(ws, r.runId))).toBe(false);
    expect(existsSync(join(dir, "result-api.patch"))).toBe(false);
    expect(await gitIn(join(folder, "api"), "for-each-ref", `refs/pairloop/${r.runId}`)).toBe("");
    expect(logs.at(-1)).toBe("Fix that, then run the same prompt again (or add --allow-failing-tests to go ahead anyway).");
    expect(logs.filter((l) => /\b(?:resume|restore|apply|discard)\b/.test(l))).toEqual([]);
    await rm(join(folder, "api", "check.mjs"));
  });

  it("ws run: --allow-failing-tests spares only the member that couldn't run before and still can't; one green before gates and is fixed", async () => {
    // api can never run its tests; web's passed before the change
    await writeFile(join(folder, "api", "check.mjs"), 'console.log("sh: vitest: command not found"); process.exit(127);\n');
    await writeFile(join(folder, "web", "check.mjs"), CHECK);
    await writeFile(join(folder, "web", "score.txt"), "1 0\n");
    const ws = await workspace(["api", "web"], ["tests:", "  members:", '    api: "node check.mjs"', '    web: "node check.mjs"', 'verify: { allow: ["node check.mjs"] }']);
    const plan = PLAN.replace("- `api/a.txt`", "- `api/a.txt`\n- `web/score.txt`");
    const r = await run(
      ws,
      {
        planner: [{ output: plan }],
        // the build breaks web; the fix mends it
        implementer: [writes({ "api/a.txt": "a\n", "web/score.txt": "1 1\n" }), writes({ "web/score.txt": "2 0\n" })],
        reviewer: [review("accept"), review("accept")],
      },
      { allowFailingTests: true },
    );
    expect(r.exitCode, logs.join("\n")).toBe(0);
    expect(r.status.baseline?.members?.map((m) => [m.name, m.exitCode, m.environment ?? false])).toEqual([["api", 127, true], ["web", 0, false]]);
    // round 1: api still can't run (spared), web fails (gates): a fix round names web alone
    expect(r.status.verdicts).toEqual(["fix", "accept"]);
    const first = JSON.parse(await readFile(join(runDirOf(ws, r.runId), "findings-1.json"), "utf8"));
    expect(first.findings.map((f: { title: string; check: string }) => [f.title, f.check])).toEqual([["Tests fail", "web: node check.mjs"]]);
    expect(r.status.rounds.at(-1)!.tests!.members!.map((m) => [m.name, m.exitCode])).toEqual([["api", 127], ["web", 0]]);
    for (const f of ["api/check.mjs", "web/check.mjs", "web/score.txt"]) await rm(join(folder, f));
  });

  it("ws run: a member whose tests ran and failed before any change carries on", async () => {
    await writeFile(join(folder, "api", "check.mjs"), CHECK);
    const ws = await workspace(["api", "web"], ["tests:", "  members:", '    api: "node check.mjs"']);
    const r = await run(ws, { planner: [{ output: PLAN }], implementer: [writes({ "api/a.txt": "x\n" })], reviewer: [review("ask_human")] });
    expect(r.exitCode).toBe(3);
    expect(r.status.reason).toMatch(/reviewer asks for a human/);
    expect(r.status.baseline_environment).toBeUndefined();
    expect(logs.find((l) => l.startsWith("[test] before any change: failed in "))).toMatch(
      /^\[test\] before any change: failed in \d+\.\ds: api \(exit 1\); carrying on, since your prompt may be about these failures$/,
    );
    await rm(join(folder, "api", "check.mjs"));
  });

  it("ws run: the replan and best-round restore hints name the workspace and run as printed from a folder outside it", async () => {
    await writeFile(join(folder, "api", "check.mjs"), CHECK);
    const ws = await workspace(["api", "web"], ["tests:", "  baseline: false", "  members:", '    api: "node check.mjs"', 'verify: { allow: ["node check.mjs"] }'], "my shop");
    const flag = `--workspace "${ws.file}"`;
    const plan = PLAN.replace("api/a.txt", "api/score.txt");
    const replan: FakeStep = { output: JSON.stringify({ verdict: "fix", summary: "wrong way", findings: [], plan_issues: ["wrong approach"] }) };
    const r = await run(ws, {
      planner: [{ output: plan }, { output: plan }],
      // first plan: 1 passing; after the replan: 3 passing (one failing), then 2 passing and none failing
      implementer: [writes({ "api/score.txt": "1 0\n" }), writes({ "api/score.txt": "3 1\n" }), writes({ "api/score.txt": "2 0\n" })],
      reviewer: [replan, review("accept"), review("accept")],
    });
    expect(r.exitCode, logs.join("\n")).toBe(0);
    expect(r.status.replans).toBe(1);
    // the earlier attempt and the better round each sit under a snapshot label the line names
    const replanned = logs.find((l) => l.startsWith("[replan] back to the starting tree"))!;
    expect(replanned).toMatch(new RegExp(`pairloop restore ${r.runId} \\S+ ${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
    const best = logs.find((l) => l.includes("passed more tests"))!;
    expect(best).toMatch(new RegExp(`^Round \\S+ passed more tests; pairloop restore ${r.runId} \\S+ ${flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} brings it back\\.$`));

    const back = await runHint(best);
    expect(back.exitCode, back.stderr).toBe(0);
    expect(await readFile(join(treesOf(ws, r.runId), "api", "score.txt"), "utf8")).toBe("3 1\n");
    const before = await runHint(replanned);
    expect(before.exitCode, before.stderr).toBe(0);
    expect(await readFile(join(treesOf(ws, r.runId), "api", "score.txt"), "utf8")).toBe("1 0\n");
    await rm(join(folder, "api", "check.mjs"));
  });
});

// ---- a single repo is one member named "" ----------------------------------------------------------

/**
 * Recorded from a run on the code before members existed (v5 @ d57bd39), with fixed git dates so every sha is
 * stable. Paths are under <root>; times are left out.
 */
const RECORDED: Record<string, unknown> = {
  "project": {
    "status": {
      "id": "20261211-000000-0001",
      "prompt": "make the tests pass",
      "state": "accepted",
      "step": "done",
      "round": 2,
      "replans": 0,
      "verdicts": [
        "fix",
        "accept"
      ],
      "snapshots": {
        "start": "refs/pairloop/20261211-000000-0001/start",
        "build": "refs/pairloop/20261211-000000-0001/build",
        "fix-1": "refs/pairloop/20261211-000000-0001/fix-1"
      },
      "base_ref": "81719ea2d3bb503343326f35c88ac241f5e51dc5",
      "head": {
        "commit": "81719ea2d3bb503343326f35c88ac241f5e51dc5",
        "branch": "refs/heads/main"
      },
      "label": "fix-1",
      "rounds": [
        {
          "round": 1,
          "label": "build",
          "tests": {
            "ran": true,
            "exitCode": 1,
            "passed": 2,
            "failed": 1,
            "timedOut": false
          },
          "diff_sha": "b9da9b50f73796400dd8f4be842cb67320daddb9de962650f11126d9ac8e00a2"
        },
        {
          "round": 2,
          "label": "fix-1",
          "tests": {
            "ran": true,
            "exitCode": 0,
            "passed": 3,
            "failed": 0,
            "timedOut": false
          },
          "diff_sha": "52081ddd8f19a91c27c85c82e0166e6720130d3792fef2a1b246a6e424699e81"
        }
      ],
      "last_review_round": 2
    },
    "review1": "You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.\n\n## Output\n\nExample shape:\n\n```json\n{\n  \"asked\": [\n    {\n      \"item\": \"one bullet or sentence of the user prompt, copied word for word\",\n      \"status\": \"done | partly | not_done\",\n      \"where\": \"src/file.ts:12, or what is missing\"\n    }\n  ],\n  \"verdict\": \"fix\",\n  \"summary\": \"one sentence\",\n  \"prompt_issues\": [\n    \"string\"\n  ],\n  \"plan_issues\": [\n    \"string\"\n  ],\n  \"findings\": [\n    {\n      \"id\": \"R<round>.1\",\n      \"severity\": \"must_fix | should_fix | optional\",\n      \"title\": \"short title\",\n      \"where\": \"src/file.ts:12 functionName()\",\n      \"problem\": \"what is wrong\",\n      \"why\": \"what a user would hit\",\n      \"fix\": \"what to change\",\n      \"check\": \"a shell command that fails today\"\n    }\n  ],\n  \"notes\": [\n    {\n      \"title\": \"short title\",\n      \"detail\": \"what the person needs to do, and why\"\n    }\n  ],\n  \"previous\": [\n    {\n      \"id\": \"R<round-1>.1\",\n      \"status\": \"fixed | partly_fixed | not_fixed | worse\"\n    }\n  ]\n}\n```\n\n`verdict` is exactly one of these words:\n\n- `accept`: the change does what the prompt asked and nothing must be fixed. Findings that are only should_fix or optional can go with it.\n- `fix`: at least one finding is must_fix, and the implementer can fix it. Leave `prompt_issues` and `plan_issues` empty: anything in them turns this into `replan`.\n- `escalate`: the plan is right but the work is too hard for this implementer, so another fix round won't get there. The escalation agent takes over.\n- `replan`: the plan itself is wrong. Say how in `plan_issues` or `prompt_issues`; the work starts over from a new plan.\n- `ask_human`: only a person can settle it, such as a prompt that contradicts itself or a decision that isn't yours. The run stops; put the question in `summary`.\n\n## How to review\n\nFill `asked` first: one entry for each bullet or sentence of the user prompt that asks for something. Copy it word for word; a summary drops the part that was missed. Then find every part of it in the diff. Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something. `done` means done the way the prompt says and in the place it says (the file, template, account or service it names). Done somewhere else or another way is `partly`, even when the plan explains why; say the difference in `where`. Anything the prompt itself rules out for this run isn't asked for.\n\nAn item that isn't `done` is also a must_fix finding when the implementer can do it. When it can't (the file isn't in the project, or a person has to decide), leave it in `asked` and say in `where`, in one short sentence, what it needs. The person is shown every item that isn't `done`, so don't repeat one in `notes`.\n\nBefore you write that the rest of the project does something (\"every other table sets a name\"), search the project first and name a file that shows it in the finding. Leave out what you couldn't confirm.\n\n## Rules for `check`\n\nA check is one shell command that fails on the current code. It must start with one of these prefixes: `node check.mjs`. Write one plain command: no chaining (`;`, `&&`, `||`, `&`), no pipes, no redirects (including `>` and `2>&1`), no subshells or parentheses, no backticks and no `$`. A command that breaks these rules is not run, and the finding is demoted.\n\n## User prompt\n\nmake the tests pass\n\n## Plan\n\n## Goal\nMake the change.\n\n## Files\n- `score.txt`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- `node check.mjs`\n\n## Difficulty\neasy\n\n\nFinding ids must be R1.<n>, counting from 1, so this round's ids read R1.1, R1.2 and so on (R<round>.<n>). In the example, R<round> is 1 and R<round-1> is 0.\n\nReply with only the JSON object, nothing else.\n\n## Diff\n\n```diff\ndiff --git a/README.md b/README.md\nindex 83c831f..df97349 100644\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# test\n+# changed\ndiff --git a/blob.bin b/blob.bin\nnew file mode 100644\nindex 0000000..1b31c59\nBinary files /dev/null and b/blob.bin differ\ndiff --git a/score.txt b/score.txt\nnew file mode 100644\nindex 0000000..cba3471\n--- /dev/null\n+++ b/score.txt\n@@ -0,0 +1 @@\n+2 1\n```\n\n## Test result\n\nran: true, passed: 2, failed: 1, exit code: 1, timed out: false\n\nLast 200 lines:\n\n```\nTests: 2 passed, 1 failed\n```\n\n## What the implementer can change\n\nThe implementer may write the plan's paths below, plus any path inside the project that a finding names in its `where`; it can't run commands or install packages:\n\n- `score.txt`\n\nSo a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).\n",
    "review2": "You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.\n\n## Output\n\nExample shape:\n\n```json\n{\n  \"asked\": [\n    {\n      \"item\": \"one bullet or sentence of the user prompt, copied word for word\",\n      \"status\": \"done | partly | not_done\",\n      \"where\": \"src/file.ts:12, or what is missing\"\n    }\n  ],\n  \"verdict\": \"fix\",\n  \"summary\": \"one sentence\",\n  \"prompt_issues\": [\n    \"string\"\n  ],\n  \"plan_issues\": [\n    \"string\"\n  ],\n  \"findings\": [\n    {\n      \"id\": \"R<round>.1\",\n      \"severity\": \"must_fix | should_fix | optional\",\n      \"title\": \"short title\",\n      \"where\": \"src/file.ts:12 functionName()\",\n      \"problem\": \"what is wrong\",\n      \"why\": \"what a user would hit\",\n      \"fix\": \"what to change\",\n      \"check\": \"a shell command that fails today\"\n    }\n  ],\n  \"notes\": [\n    {\n      \"title\": \"short title\",\n      \"detail\": \"what the person needs to do, and why\"\n    }\n  ],\n  \"previous\": [\n    {\n      \"id\": \"R<round-1>.1\",\n      \"status\": \"fixed | partly_fixed | not_fixed | worse\"\n    }\n  ]\n}\n```\n\n`verdict` is exactly one of these words:\n\n- `accept`: the change does what the prompt asked and nothing must be fixed. Findings that are only should_fix or optional can go with it.\n- `fix`: at least one finding is must_fix, and the implementer can fix it. Leave `prompt_issues` and `plan_issues` empty: anything in them turns this into `replan`.\n- `escalate`: the plan is right but the work is too hard for this implementer, so another fix round won't get there. The escalation agent takes over.\n- `replan`: the plan itself is wrong. Say how in `plan_issues` or `prompt_issues`; the work starts over from a new plan.\n- `ask_human`: only a person can settle it, such as a prompt that contradicts itself or a decision that isn't yours. The run stops; put the question in `summary`.\n\n## How to review\n\nFill `asked` first: one entry for each bullet or sentence of the user prompt that asks for something. Copy it word for word; a summary drops the part that was missed. Then find every part of it in the diff. Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something. `done` means done the way the prompt says and in the place it says (the file, template, account or service it names). Done somewhere else or another way is `partly`, even when the plan explains why; say the difference in `where`. Anything the prompt itself rules out for this run isn't asked for.\n\nAn item that isn't `done` is also a must_fix finding when the implementer can do it. When it can't (the file isn't in the project, or a person has to decide), leave it in `asked` and say in `where`, in one short sentence, what it needs. The person is shown every item that isn't `done`, so don't repeat one in `notes`.\n\nBefore you write that the rest of the project does something (\"every other table sets a name\"), search the project first and name a file that shows it in the finding. Leave out what you couldn't confirm.\n\n## Rules for `check`\n\nA check is one shell command that fails on the current code. It must start with one of these prefixes: `node check.mjs`. Write one plain command: no chaining (`;`, `&&`, `||`, `&`), no pipes, no redirects (including `>` and `2>&1`), no subshells or parentheses, no backticks and no `$`. A command that breaks these rules is not run, and the finding is demoted.\n\n## User prompt\n\nmake the tests pass\n\n## Plan\n\n## Goal\nMake the change.\n\n## Files\n- `score.txt`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- `node check.mjs`\n\n## Difficulty\neasy\n\n\nFinding ids must be R2.<n>, counting from 1, so this round's ids read R2.1, R2.2 and so on (R<round>.<n>). In the example, R<round> is 2 and R<round-1> is 1.\n\nReply with only the JSON object, nothing else.\n\n## Diff\n\n```diff\ndiff --git a/README.md b/README.md\nindex 83c831f..df97349 100644\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# test\n+# changed\ndiff --git a/blob.bin b/blob.bin\nnew file mode 100644\nindex 0000000..1b31c59\nBinary files /dev/null and b/blob.bin differ\ndiff --git a/score.txt b/score.txt\nnew file mode 100644\nindex 0000000..5c91fc4\n--- /dev/null\n+++ b/score.txt\n@@ -0,0 +1 @@\n+3 0\n```\n\n## Test result\n\nran: true, passed: 3, failed: 0, exit code: 0, timed out: false\n\nLast 200 lines:\n\n```\nTests: 3 passed, 0 failed\n```\n\n## What the implementer can change\n\nThe implementer may write the plan's paths below, plus any path inside the project that a finding names in its `where`; it can't run commands or install packages:\n\n- `score.txt`\n\nSo a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).\n\n## Previous findings\n\n```json\n{\n  \"asked\": [],\n  \"verdict\": \"fix\",\n  \"summary\": \"reviewer said fix\",\n  \"prompt_issues\": [],\n  \"plan_issues\": [],\n  \"findings\": [\n    {\n      \"id\": \"R1.1\",\n      \"severity\": \"must_fix\",\n      \"title\": \"Score fails\",\n      \"where\": \"score.txt:1\",\n      \"problem\": \"p\",\n      \"why\": \"w\",\n      \"fix\": \"f\",\n      \"check\": \"node check.mjs\"\n    }\n  ],\n  \"notes\": [],\n  \"previous\": []\n}\n```\n\nFill `previous` with a status (fixed, partly_fixed, not_fixed or worse) for each previous finding id.\n"
  },
  "worktree": {
    "status": {
      "id": "20261211-000000-0001",
      "prompt": "make the tests pass",
      "state": "accepted",
      "step": "done",
      "round": 2,
      "replans": 0,
      "verdicts": [
        "fix",
        "accept"
      ],
      "snapshots": {
        "start": "refs/pairloop/20261211-000000-0001/start",
        "build": "refs/pairloop/20261211-000000-0001/build",
        "fix-1": "refs/pairloop/20261211-000000-0001/fix-1"
      },
      "base_ref": "81719ea2d3bb503343326f35c88ac241f5e51dc5",
      "head": {
        "commit": "81719ea2d3bb503343326f35c88ac241f5e51dc5",
        "branch": null
      },
      "label": "fix-1",
      "rounds": [
        {
          "round": 1,
          "label": "build",
          "tests": {
            "ran": true,
            "exitCode": 1,
            "passed": 2,
            "failed": 1,
            "timedOut": false
          },
          "diff_sha": "b9da9b50f73796400dd8f4be842cb67320daddb9de962650f11126d9ac8e00a2"
        },
        {
          "round": 2,
          "label": "fix-1",
          "tests": {
            "ran": true,
            "exitCode": 0,
            "passed": 3,
            "failed": 0,
            "timedOut": false
          },
          "diff_sha": "52081ddd8f19a91c27c85c82e0166e6720130d3792fef2a1b246a6e424699e81"
        }
      ],
      "worktree": "<root>/.pairloop/worktrees/20261211-000000-0001",
      "links": [],
      "last_review_round": 2
    },
    "review1": "You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.\n\n## Output\n\nExample shape:\n\n```json\n{\n  \"asked\": [\n    {\n      \"item\": \"one bullet or sentence of the user prompt, copied word for word\",\n      \"status\": \"done | partly | not_done\",\n      \"where\": \"src/file.ts:12, or what is missing\"\n    }\n  ],\n  \"verdict\": \"fix\",\n  \"summary\": \"one sentence\",\n  \"prompt_issues\": [\n    \"string\"\n  ],\n  \"plan_issues\": [\n    \"string\"\n  ],\n  \"findings\": [\n    {\n      \"id\": \"R<round>.1\",\n      \"severity\": \"must_fix | should_fix | optional\",\n      \"title\": \"short title\",\n      \"where\": \"src/file.ts:12 functionName()\",\n      \"problem\": \"what is wrong\",\n      \"why\": \"what a user would hit\",\n      \"fix\": \"what to change\",\n      \"check\": \"a shell command that fails today\"\n    }\n  ],\n  \"notes\": [\n    {\n      \"title\": \"short title\",\n      \"detail\": \"what the person needs to do, and why\"\n    }\n  ],\n  \"previous\": [\n    {\n      \"id\": \"R<round-1>.1\",\n      \"status\": \"fixed | partly_fixed | not_fixed | worse\"\n    }\n  ]\n}\n```\n\n`verdict` is exactly one of these words:\n\n- `accept`: the change does what the prompt asked and nothing must be fixed. Findings that are only should_fix or optional can go with it.\n- `fix`: at least one finding is must_fix, and the implementer can fix it. Leave `prompt_issues` and `plan_issues` empty: anything in them turns this into `replan`.\n- `escalate`: the plan is right but the work is too hard for this implementer, so another fix round won't get there. The escalation agent takes over.\n- `replan`: the plan itself is wrong. Say how in `plan_issues` or `prompt_issues`; the work starts over from a new plan.\n- `ask_human`: only a person can settle it, such as a prompt that contradicts itself or a decision that isn't yours. The run stops; put the question in `summary`.\n\n## How to review\n\nFill `asked` first: one entry for each bullet or sentence of the user prompt that asks for something. Copy it word for word; a summary drops the part that was missed. Then find every part of it in the diff. Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something. `done` means done the way the prompt says and in the place it says (the file, template, account or service it names). Done somewhere else or another way is `partly`, even when the plan explains why; say the difference in `where`. Anything the prompt itself rules out for this run isn't asked for.\n\nAn item that isn't `done` is also a must_fix finding when the implementer can do it. When it can't (the file isn't in the project, or a person has to decide), leave it in `asked` and say in `where`, in one short sentence, what it needs. The person is shown every item that isn't `done`, so don't repeat one in `notes`.\n\nBefore you write that the rest of the project does something (\"every other table sets a name\"), search the project first and name a file that shows it in the finding. Leave out what you couldn't confirm.\n\n## Rules for `check`\n\nA check is one shell command that fails on the current code. It must start with one of these prefixes: `node check.mjs`. Write one plain command: no chaining (`;`, `&&`, `||`, `&`), no pipes, no redirects (including `>` and `2>&1`), no subshells or parentheses, no backticks and no `$`. A command that breaks these rules is not run, and the finding is demoted.\n\n## User prompt\n\nmake the tests pass\n\n## Plan\n\n## Goal\nMake the change.\n\n## Files\n- `score.txt`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- `node check.mjs`\n\n## Difficulty\neasy\n\n\nFinding ids must be R1.<n>, counting from 1, so this round's ids read R1.1, R1.2 and so on (R<round>.<n>). In the example, R<round> is 1 and R<round-1> is 0.\n\nReply with only the JSON object, nothing else.\n\n## Diff\n\n```diff\ndiff --git a/README.md b/README.md\nindex 83c831f..df97349 100644\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# test\n+# changed\ndiff --git a/blob.bin b/blob.bin\nnew file mode 100644\nindex 0000000..1b31c59\nBinary files /dev/null and b/blob.bin differ\ndiff --git a/score.txt b/score.txt\nnew file mode 100644\nindex 0000000..cba3471\n--- /dev/null\n+++ b/score.txt\n@@ -0,0 +1 @@\n+2 1\n```\n\n## Test result\n\nran: true, passed: 2, failed: 1, exit code: 1, timed out: false\n\nLast 200 lines:\n\n```\nTests: 2 passed, 1 failed\n```\n\n## What the implementer can change\n\nThe implementer may write the plan's paths below, plus any path inside the project that a finding names in its `where`; it can't run commands or install packages:\n\n- `score.txt`\n\nSo a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).\n",
    "review2": "You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.\n\n## Output\n\nExample shape:\n\n```json\n{\n  \"asked\": [\n    {\n      \"item\": \"one bullet or sentence of the user prompt, copied word for word\",\n      \"status\": \"done | partly | not_done\",\n      \"where\": \"src/file.ts:12, or what is missing\"\n    }\n  ],\n  \"verdict\": \"fix\",\n  \"summary\": \"one sentence\",\n  \"prompt_issues\": [\n    \"string\"\n  ],\n  \"plan_issues\": [\n    \"string\"\n  ],\n  \"findings\": [\n    {\n      \"id\": \"R<round>.1\",\n      \"severity\": \"must_fix | should_fix | optional\",\n      \"title\": \"short title\",\n      \"where\": \"src/file.ts:12 functionName()\",\n      \"problem\": \"what is wrong\",\n      \"why\": \"what a user would hit\",\n      \"fix\": \"what to change\",\n      \"check\": \"a shell command that fails today\"\n    }\n  ],\n  \"notes\": [\n    {\n      \"title\": \"short title\",\n      \"detail\": \"what the person needs to do, and why\"\n    }\n  ],\n  \"previous\": [\n    {\n      \"id\": \"R<round-1>.1\",\n      \"status\": \"fixed | partly_fixed | not_fixed | worse\"\n    }\n  ]\n}\n```\n\n`verdict` is exactly one of these words:\n\n- `accept`: the change does what the prompt asked and nothing must be fixed. Findings that are only should_fix or optional can go with it.\n- `fix`: at least one finding is must_fix, and the implementer can fix it. Leave `prompt_issues` and `plan_issues` empty: anything in them turns this into `replan`.\n- `escalate`: the plan is right but the work is too hard for this implementer, so another fix round won't get there. The escalation agent takes over.\n- `replan`: the plan itself is wrong. Say how in `plan_issues` or `prompt_issues`; the work starts over from a new plan.\n- `ask_human`: only a person can settle it, such as a prompt that contradicts itself or a decision that isn't yours. The run stops; put the question in `summary`.\n\n## How to review\n\nFill `asked` first: one entry for each bullet or sentence of the user prompt that asks for something. Copy it word for word; a summary drops the part that was missed. Then find every part of it in the diff. Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something. `done` means done the way the prompt says and in the place it says (the file, template, account or service it names). Done somewhere else or another way is `partly`, even when the plan explains why; say the difference in `where`. Anything the prompt itself rules out for this run isn't asked for.\n\nAn item that isn't `done` is also a must_fix finding when the implementer can do it. When it can't (the file isn't in the project, or a person has to decide), leave it in `asked` and say in `where`, in one short sentence, what it needs. The person is shown every item that isn't `done`, so don't repeat one in `notes`.\n\nBefore you write that the rest of the project does something (\"every other table sets a name\"), search the project first and name a file that shows it in the finding. Leave out what you couldn't confirm.\n\n## Rules for `check`\n\nA check is one shell command that fails on the current code. It must start with one of these prefixes: `node check.mjs`. Write one plain command: no chaining (`;`, `&&`, `||`, `&`), no pipes, no redirects (including `>` and `2>&1`), no subshells or parentheses, no backticks and no `$`. A command that breaks these rules is not run, and the finding is demoted.\n\n## User prompt\n\nmake the tests pass\n\n## Plan\n\n## Goal\nMake the change.\n\n## Files\n- `score.txt`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- `node check.mjs`\n\n## Difficulty\neasy\n\n\nFinding ids must be R2.<n>, counting from 1, so this round's ids read R2.1, R2.2 and so on (R<round>.<n>). In the example, R<round> is 2 and R<round-1> is 1.\n\nReply with only the JSON object, nothing else.\n\n## Diff\n\n```diff\ndiff --git a/README.md b/README.md\nindex 83c831f..df97349 100644\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-# test\n+# changed\ndiff --git a/blob.bin b/blob.bin\nnew file mode 100644\nindex 0000000..1b31c59\nBinary files /dev/null and b/blob.bin differ\ndiff --git a/score.txt b/score.txt\nnew file mode 100644\nindex 0000000..5c91fc4\n--- /dev/null\n+++ b/score.txt\n@@ -0,0 +1 @@\n+3 0\n```\n\n## Test result\n\nran: true, passed: 3, failed: 0, exit code: 0, timed out: false\n\nLast 200 lines:\n\n```\nTests: 3 passed, 0 failed\n```\n\n## What the implementer can change\n\nThe implementer may write the plan's paths below, plus any path inside the project that a finding names in its `where`; it can't run commands or install packages:\n\n- `score.txt`\n\nSo a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).\n\n## Previous findings\n\n```json\n{\n  \"asked\": [],\n  \"verdict\": \"fix\",\n  \"summary\": \"reviewer said fix\",\n  \"prompt_issues\": [],\n  \"plan_issues\": [],\n  \"findings\": [\n    {\n      \"id\": \"R1.1\",\n      \"severity\": \"must_fix\",\n      \"title\": \"Score fails\",\n      \"where\": \"score.txt:1\",\n      \"problem\": \"p\",\n      \"why\": \"w\",\n      \"fix\": \"f\",\n      \"check\": \"node check.mjs\"\n    }\n  ],\n  \"notes\": [],\n  \"previous\": []\n}\n```\n\nFill `previous` with a status (fixed, partly_fixed, not_fixed or worse) for each previous finding id.\n",
    "patch": {
      "bytes": 604,
      "sha256": "88626b9e23ad370e57574aa8a54d542b120ddb883f8ed26fc3627ef756e90892"
    }
  }
};

describe("single repo", () => {
  const DATE = "2026-12-11T00:00:00Z";
  const saved = { a: process.env.GIT_AUTHOR_DATE, c: process.env.GIT_COMMITTER_DATE };
  beforeAll(() => {
    process.env.GIT_AUTHOR_DATE = DATE;
    process.env.GIT_COMMITTER_DATE = DATE;
  });
  afterAll(() => {
    for (const [k, v] of [["GIT_AUTHOR_DATE", saved.a], ["GIT_COMMITTER_DATE", saved.c]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  async function record(worktree: boolean): Promise<Record<string, unknown>> {
    const repo = await makeRepo();
    const root = repo.root;
    try {
      const git = (...a: string[]) => execa("git", a, { cwd: root });
      await writeFile(join(root, "check.mjs"), CHECK);
      await git("add", "-A");
      await git("commit", "-q", "-m", "check");
      await mkdir(join(root, ".pairloop"), { recursive: true });
      await writeFile(
        join(root, ".pairloop", "config.yaml"),
        [...ROLES_YAML, "loop: { max_fix_rounds: 2, difficulty_gate: true, verify_findings: true }", 'tests: { command: "node check.mjs", timeout_s: 30, baseline: false }', 'verify: { allow: ["node check.mjs"] }', ""].join("\n"),
      );
      const plan = PLAN.replace("api/a.txt", "score.txt");
      const build: Agent = {
        name: "build",
        async run(task: AgentTask) {
          await writeFile(join(task.cwd, "score.txt"), "2 1\n");
          await writeFile(join(task.cwd, "blob.bin"), Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
          await writeFile(join(task.cwd, "README.md"), "# changed\n");
          return ok();
        },
      };
      let calls = 0;
      const implementer: Agent = { name: "impl", run: (t) => (calls++ === 0 ? build.run(t) : new FakeAgent([{ write: { "score.txt": "3 0\n" } }]).run(t)) };
      const finding = { id: "R1.1", severity: "must_fix", title: "Score fails", where: "score.txt:1", problem: "p", why: "w", fix: "f", check: "node check.mjs" };
      const r = await runLoop(root, "make the tests pass", {
        agents: agents({ planner: [{ output: plan }], implementer, reviewer: [review("fix", [finding]), review("accept")] }),
        log: () => {},
        worktree,
        runId: "20261211-000000-0001",
      });
      const dir = join(root, ".pairloop", "runs", r.runId);
      const norm = (s: string) => s.split(root).join("<root>");
      const status = JSON.parse(norm(await readFile(join(dir, "status.json"), "utf8"))) as Record<string, unknown>;
      delete status.started_at;
      delete status.updated_at;
      delete status.cost; // the golden predates the cost line; summary.test covers it
      const out: Record<string, unknown> = {
        status,
        review1: norm(await readFile(join(dir, "review-prompt-1.md"), "utf8")),
        review2: norm(await readFile(join(dir, "review-prompt-2.md"), "utf8")),
      };
      if (worktree) {
        const patch = await readFile(join(dir, "result.patch"));
        out.patch = { bytes: patch.length, sha256: createHash("sha256").update(patch).digest("hex") };
      }
      return out;
    } finally {
      await repo.cleanup();
    }
  }

  it('single repo: one member named "" gives the same snapshots, diff and patch as before', async () => {
    const got = { project: await record(false), worktree: await record(true) };
    if (process.env.PAIRLOOP_RECORD) await writeFile(process.env.PAIRLOOP_RECORD, JSON.stringify(got, null, 2));
    // as text, so key order counts too
    expect(JSON.stringify(got, null, 2)).toBe(JSON.stringify(RECORDED, null, 2));
  });
});
