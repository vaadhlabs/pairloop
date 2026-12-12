import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import { benchCommand } from "../../src/commands/bench.js";
import { addWorktree, ensureExcludes, removeLiveWorktreesSync, sweepBenchWorktrees } from "../../src/git/git.js";
import { makeRepo } from "../helpers/repo.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const PLAN = "## Goal\nWrite it.\n\n## Files\n- `out.txt`\n\n## Steps\n1. Write out.txt\n\n## Acceptance checks\n- `true`\n\n## Difficulty\neasy\n";
const ACCEPT = JSON.stringify({ verdict: "accept", summary: "s", findings: [] });

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let tasksDir: string;
let out: string[];
const git = async (...a: string[]) => (await execa("git", a, { cwd: root })).stdout;
const agentsFor = (impl: FakeStep[] = [{ write: { "out.txt": "hi" } }]) => () => ({
  planner: new FakeAgent([{ output: PLAN }]),
  implementer: new FakeAgent(impl),
  reviewer: new FakeAgent([{ output: ACCEPT }]),
  escalation: null,
});
const writeCfg = async (name: string, extra = "") => {
  const p = join(root, name);
  await writeFile(p, [
    "version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }",
    "  reviewer: { agent: claude-code }", "  escalation: none", "loop: { max_fix_rounds: 1, difficulty_gate: true, verify_findings: false }", extra, "",
  ].join("\n"));
  return p;
};
const addTask = async (name: string, check: string) => {
  await mkdir(join(tasksDir, name), { recursive: true });
  await writeFile(join(tasksDir, name, "task.yaml"), `prompt: write out.txt\ncheck: ${JSON.stringify(check)}\ntimeout_s: 30\n`);
};

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  tasksDir = join(root, "tasks");
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repo.cleanup();
});

const commitAll = async () => {
  await git("add", "-A");
  await git("commit", "-q", "-m", "setup");
};
const benchIds = async () => (existsSync(join(root, ".pairloop", "bench")) ? await readdir(join(root, ".pairloop", "bench")) : []);

describe("bench command", () => {
  it("bench: the lock-file exit listener is added once per process, not per bench", async () => {
    await addTask("a", "true");
    const cfg = await writeCfg("c.yaml");
    await commitAll();
    vi.resetModules();
    const fresh = await import("../../src/commands/bench.js");
    const hooked = () => process.listeners("exit").filter((f) => f === fresh.dropLock).length;
    expect(hooked()).toBe(0);
    expect(await fresh.benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    expect(hooked()).toBe(1);
    expect(await fresh.benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    expect(hooked()).toBe(1);
    process.off("exit", fresh.dropLock);
    // the one listener removes a lock only while a bench holds it
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("bench: --export-diffs writes lettered diffs and a key, and refuses a folder that already has files", async () => {
    await addTask("a", "test -f out.txt");
    const one = await writeCfg("one.yaml");
    const two = await writeCfg("two.yaml");
    await commitAll();
    const dest = join(root, "..", `export-${Date.now()}`);
    try {
      expect(await benchCommand(root, tasksDir, { config: [one, two], repeat: 1, exportDiffs: dest }, { agentsFor: agentsFor() })).toBe(0);
      expect((await readdir(join(dest, "a"))).sort()).toEqual(["A.diff", "B.diff"]);
      const key = JSON.parse(await readFile(join(dest, "key.json"), "utf8")) as { tasks: Record<string, Record<string, string>> };
      expect(Object.values(key.tasks["a"]!).sort()).toEqual(["one", "two"]);
      expect(await readFile(join(dest, "a", "A.diff"), "utf8")).toContain("out.txt");
      out.length = 0;
      expect(await benchCommand(root, tasksDir, { config: [one], repeat: 1, exportDiffs: dest }, { agentsFor: agentsFor() })).toBe(1);
      expect(out.join("\n")).toContain("is not empty");
    } finally {
      await rm(dest, { recursive: true, force: true });
    }
  });

  it("bench: says once per arm which roles use a login, and refuses them under unattended.require_api_key", async () => {
    await addTask("a", "true");
    const cfg = await writeCfg("c.yaml");
    const strict = await writeCfg("strict.yaml", "unattended: { require_api_key: true }");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    expect(out.filter((l) => l.includes("uses your"))).toEqual([
      "c: roles.planner uses your claude-code login; unattended runs should use an API key (auth: api_key) — see docs/config.md",
      "c: roles.implementer uses your codex login; unattended runs should use an API key (auth: api_key) — see docs/config.md",
      "c: roles.reviewer uses your claude-code login; unattended runs should use an API key (auth: api_key) — see docs/config.md",
    ]);
    out.length = 0;
    const before = await benchIds();
    expect(await benchCommand(root, tasksDir, { config: [strict], solo: [strict], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toContain("strict: roles.planner uses a login; unattended.require_api_key is on");
    expect(out.join("\n")).toContain("solo-strict: roles.implementer uses a login; unattended.require_api_key is on");
    expect(await benchIds()).toEqual(before);
  });

  it("bench: an unset key variable stops the bench before any agent runs", async () => {
    await addTask("a", "true");
    const cfg = await writeCfg("k.yaml");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("planner: { agent: claude-code }", "planner: { agent: claude-code, auth: api_key, api_key_env: PAIRLOOP_TEST_NO_SUCH_KEY }"));
    await commitAll();
    let made = 0;
    const agentsMade = () => (made++, agentsFor()());
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsMade })).toBe(1);
    expect(made).toBe(0);
    expect(out.join("\n")).toContain("k: roles.planner: auth api_key needs the variable PAIRLOOP_TEST_NO_SUCH_KEY, which is not set");
    expect(await benchIds()).toEqual([]);
  });

  it("bench: a solo arm checks only the implementer, so an unset key on another role doesn't stop it", async () => {
    await addTask("a", "test -f out.txt");
    const cfg = await writeCfg("s.yaml", "unattended: { require_api_key: false }");
    await writeFile(cfg, (await readFile(cfg, "utf8")).replace("reviewer: { agent: claude-code }", "reviewer: { agent: claude-code, auth: api_key, api_key_env: PAIRLOOP_TEST_NO_SUCH_KEY }"));
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [], solo: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    expect(out.join("\n")).not.toContain("PAIRLOOP_TEST_NO_SUCH_KEY");
    expect(out.join("\n")).not.toContain("roles.reviewer");
    // the same config as a loop arm uses the reviewer, so it is refused
    out.length = 0;
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toContain("s: roles.reviewer: auth api_key needs the variable PAIRLOOP_TEST_NO_SUCH_KEY");
  });

  it("bench: refuses without --config", async () => {
    await addTask("a", "true");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [], repeat: 1 })).toBe(1);
    expect(out.join("\n")).toMatch(/--config/);
    expect(await benchIds()).toEqual([]);
  });

  it("bench: refuses two configs with the same name", async () => {
    await addTask("a", "true");
    await mkdir(join(root, "x"));
    const one = await writeCfg("same.yaml");
    await writeFile(join(root, "x", "same.yml"), await readFile(one, "utf8"));
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [one, join(root, "x", "same.yml")], repeat: 1 })).toBe(1);
    expect(out.join("\n")).toMatch(/same/);
  });

  it("bench: names a solo arm solo-<file> and reports it beside config arms", async () => {
    await addTask("a", "test -f out.txt");
    const cfg = await writeCfg("a.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [cfg], solo: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    const id = (await benchIds())[0]!;
    const res = JSON.parse(await readFile(join(root, ".pairloop", "bench", id, "results.json"), "utf8")) as { configs: string[]; results: Array<{ config: string; passed: boolean; rounds: number }> };
    expect(res.configs).toEqual(["a", "solo-a"]);
    expect(res.results.map((r) => [r.config, r.passed])).toEqual([["a", true], ["solo-a", true]]);
    expect(res.results[1]!.rounds).toBe(0);
  });

  it("bench: a bench of only --solo arms runs", async () => {
    await addTask("a", "test -f out.txt");
    const cfg = await writeCfg("a.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [], solo: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
  });

  it("bench: a solo arm may not clash with a config arm's name", async () => {
    await addTask("a", "true");
    const clash = await writeCfg("solo-a.yaml");
    const a = await writeCfg("a.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [clash], solo: [a], repeat: 1 })).toBe(1);
    expect(out.join("\n")).toContain('two arms are both named "solo-a"');
    expect(await benchIds()).toEqual([]);
  });

  it("bench: refuses a dirty tree when require_clean is on, and says which commit it tests otherwise", async () => {
    await addTask("a", "true");
    const cfg = await writeCfg("c.yaml");
    await commitAll();
    await writeFile(join(root, "dirty.txt"), "x");
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toMatch(/uncommitted changes/);
    expect(await benchIds()).toEqual([]);

    out.length = 0;
    const loose = await writeCfg("loose.yaml", "git: { require_clean: false }");
    await git("add", "-A");
    await git("commit", "-q", "-m", "more");
    await writeFile(join(root, "dirty.txt"), "y");
    expect(await benchCommand(root, tasksDir, { config: [loose], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    const head = (await git("rev-parse", "--short", "HEAD")).trim();
    expect(out[0]).toBe(`Bench tests the last commit (HEAD ${head}) unless a task names its own base; uncommitted changes are not included.`);
  });

  it("bench: writes results.json after each run", async () => {
    await addTask("a", "true");
    // passes only if the first run's result is already on disk when the second check runs
    await addTask(
      "b",
      `node -e "const fs=require('fs'),p=require('path');const d=p.join('${root}','.pairloop','bench');const id=fs.readdirSync(d)[0];const r=JSON.parse(fs.readFileSync(p.join(d,id,'results.json'),'utf8'));process.exit(r.results.length===1&&r.results[0].task==='a'?0:1)"`,
    );
    const cfg = await writeCfg("c.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    const [id] = await benchIds();
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "bench", id!, "results.json"), "utf8"));
    expect(saved.results.map((r: { task: string; passed: boolean }) => [r.task, r.passed])).toEqual([["a", true], ["b", true]]);
    const report = await readFile(join(root, ".pairloop", "bench", id!, "report.md"), "utf8");
    expect(report).toMatch(/\| c \| 2\/2 \| 100% \(34–100%\) \|/);
    expect(out.join("\n")).toMatch(/\| c \| 2\/2 \|/);
    expect(await git("status", "--porcelain")).toBe("");
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("bench: ensureExcludes keeps .pairloop/bench/ out of git status", async () => {
    await ensureExcludes(root);
    await ensureExcludes(root);
    await mkdir(join(root, ".pairloop", "bench", "x"), { recursive: true });
    await writeFile(join(root, ".pairloop", "bench", "x", "results.json"), "{}");
    expect(await git("status", "--porcelain")).toBe("");
    const text = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    expect(text.split("\n").filter((l) => l === ".pairloop/bench/")).toHaveLength(1);
  });

  it("bench: a bad config name is refused up front, before any run or lock", async () => {
    await addTask("a", "true");
    const good = await writeCfg("good.yaml");
    const bad = await writeCfg("a..b.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [good, bad], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toMatch(/config a\.\.b/);
    expect(await benchIds()).toEqual([]);
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("bench: the exit-time cleanup removes a live worktree, and a start-up sweep removes a leftover one", async () => {
    const wt1 = join(root, ".pairloop", "bench", "old", "wt-1");
    const wt2 = join(root, ".pairloop", "bench", "old", "wt-2");
    await addWorktree(root, wt1);
    removeLiveWorktreesSync();
    expect(existsSync(wt1)).toBe(false);
    expect((await git("worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
    await addWorktree(root, wt2);
    expect(await sweepBenchWorktrees(root)).toBe(1);
    expect(existsSync(wt2)).toBe(false);
    expect((await git("worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
  });

  it("bench: a bad ref or a missing hidden path stops before any run, lock or folder", async () => {
    const cfg = await writeCfg("c.yaml");
    await mkdir(join(tasksDir, "t1"), { recursive: true });
    const yaml = (extra: string) => writeFile(join(tasksDir, "t1", "task.yaml"), `prompt: p\ncheck: "true"\n${extra}`);
    await yaml("base: nope\n");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toContain('task t1: base "nope" is not a commit in this repository');
    expect(await benchIds()).toEqual([]);
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);

    out.length = 0;
    await yaml("base: HEAD~1\nhidden:\n  from: HEAD\n  paths: [x.js]\n");
    await commitAll();
    const c2 = (await git("rev-parse", "HEAD")).slice(0, 7);
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(1);
    expect(out.join("\n")).toContain(`task t1: hidden path "x.js" does not exist at ${c2}`);
    expect(await benchIds()).toEqual([]);
  });

  it("bench: a task with hidden files runs without them and the check sees them", async () => {
    const cfg = await writeCfg("c.yaml");
    await addTask("t1", 'test -f secret.txt && test -f out.txt && test "$(cat secret.txt)" = shh');
    await commitAll();
    const base = await git("rev-parse", "HEAD");
    await writeFile(join(root, "secret.txt"), "shh");
    await commitAll();
    await writeFile(
      join(tasksDir, "t1", "task.yaml"),
      `prompt: write out.txt\ncheck: 'test -f secret.txt && test -f out.txt && test "$(cat secret.txt)" = shh'\ntimeout_s: 30\nbase: ${base}\nhidden:\n  from: HEAD\n  paths: [secret.txt]\n`,
    );
    await commitAll();
    // the loop runs in the clone without secret.txt; only the check, after the reveal, finds it
    const impl = [{ write: { "out.txt": "hi" } }];
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor(impl) })).toBe(0);
    const [id] = await benchIds();
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "bench", id!, "results.json"), "utf8"));
    expect(saved.results[0]).toMatchObject({ task: "t1", passed: true });
    expect(existsSync(join(root, ".pairloop", "bench", id!, "wt-1"))).toBe(false);
    expect(await git("status", "--porcelain")).toBe("");
  });

  it("bench: holds the repo lock while it runs", async () => {
    await addTask("a", `node -e "process.exit(require('fs').existsSync('${join(root, ".pairloop", "lock")}')?0:1)"`);
    const cfg = await writeCfg("c.yaml");
    await commitAll();
    expect(await benchCommand(root, tasksDir, { config: [cfg], repeat: 1 }, { agentsFor: agentsFor() })).toBe(0);
    const [id] = await benchIds();
    const saved = JSON.parse(await readFile(join(root, ".pairloop", "bench", id!, "results.json"), "utf8"));
    expect(saved.results[0].passed).toBe(true);
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("bench Ctrl-C (built CLI)", () => {
  for (const hits of [1, 2]) it(`bench: ${hits === 1 ? "Ctrl-C" : "a double Ctrl-C"} leaves no registered worktree and no lock`, async () => {
    await addTask("a", "true");
    const cfg = await writeCfg("c.yaml");
    await commitAll();
    const scratch = await mkdtemp(join(tmpdir(), "pairloop-bench-script-"));
    try {
      const script = join(scratch, "script.json");
      await writeFile(script, JSON.stringify({ planner: [{ delayMs: 60_000, output: PLAN }] }));
      const child = execa("node", [cli, "bench", tasksDir, "--config", cfg], {
        cwd: root,
        reject: false,
        env: { NODE_ENV: "test", PAIRLOOP_FAKE_SCRIPT: script },
      });
      // wait until the run is inside its worktree, then interrupt
      const end = Date.now() + 20_000;
      while (Date.now() < end) {
        const wts = (await git("worktree", "list", "--porcelain")).split("\n").filter((l) => l.startsWith("worktree "));
        if (wts.length === 2 && existsSync(join(root, ".pairloop", "lock"))) {
          const wt = wts.map((l) => l.slice(9)).find((p) => p.includes("wt-"))!;
          if (existsSync(join(wt, ".pairloop", "runs"))) break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      child.kill("SIGINT");
      if (hits === 2) child.kill("SIGINT");
      const res = await child;
      expect(res.exitCode).toBe(hits === 1 ? 1 : res.exitCode);
      if (hits === 2) expect([1, 130]).toContain(res.exitCode);
      const wts = (await git("worktree", "list", "--porcelain")).split("\n").filter((l) => l.startsWith("worktree "));
      expect(wts).toHaveLength(1);
      expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
      const [id] = await benchIds();
      expect(await readdir(join(root, ".pairloop", "bench", id!))).not.toContain("wt-1");
      if (hits === 1) {
        expect(existsSync(join(root, ".pairloop", "bench", id!, "results.json"))).toBe(true);
        expect(existsSync(join(root, ".pairloop", "bench", id!, "report.md"))).toBe(true);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
