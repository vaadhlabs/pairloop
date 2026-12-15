import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandAgent } from "../../src/agents/command.js";
import { readRules, workspaceReadRoots } from "../../src/agents/scope.js";
import { PRESETS } from "../../src/agents/presets.js";
import type { AgentTask } from "../../src/agents/types.js";
import type { RoleConfig } from "../../src/config/schema.js";

const echo = [process.execPath, fileURLToPath(new URL("../fixtures/bin/echo-agent.mjs", import.meta.url))];
const rc = (): RoleConfig => ({ agent: "x", timeout_s: 60 });
const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

type Made = { argv: string[]; cwd: string; base: string };

/**
 * Runs claude-code (through the echo binary) in base/<workName>: member api with node_modules linked to
 * base/repo/node_modules (a link pairloop made), plus whatever `prep` adds. `links` is what pairloop recorded.
 */
async function run(over: Partial<AgentTask>, workspace: boolean, opts: { workName?: string; links?: string[]; prep?: (base: string, cwd: string) => Promise<void> } = {}): Promise<Made> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "pairloop-scope-")));
  dirs.push(base);
  const cwd = join(base, opts.workName ?? "work");
  const linked = join(base, "repo", "node_modules");
  await mkdir(join(cwd, "api"), { recursive: true });
  await mkdir(linked, { recursive: true });
  await symlink(linked, join(cwd, "api", "node_modules"));
  await opts.prep?.(base, cwd);
  const promptFile = join(base, "prompt.md");
  await writeFile(promptFile, "p");
  const task: AgentTask = {
    role: "reviewer", mode: "read_only", cwd, runDir: base, promptFile, systemText: "", timeoutMs: 20000,
    ...(workspace ? { members: [{ name: "api", tree: join(cwd, "api"), links: opts.links ?? ["node_modules"] }] } : {}), ...over,
  };
  const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo).run(task);
  return { argv: (JSON.parse(r.stdout) as { argv: string[] }).argv, cwd, base };
}
const after = (argv: string[], flag: string) => {
  const joined = argv.find((a) => a.startsWith(`${flag}=`));
  return joined ? joined.slice(flag.length + 1) : argv[argv.indexOf(flag) + 1]!;
};

describe("workspace scope", () => {
  it("scope: a workspace implementer with a helper gets one --allowedTools holding the read rules and the helper", async () => {
    const { argv, cwd } = await run({ role: "implementer", mode: "edit", mcpConfigPath: "/x/mcp.json" }, true);
    const flags = argv.filter((a) => a === "--allowedTools" || a.startsWith("--allowedTools="));
    expect(flags).toHaveLength(1);
    const allow = after(argv, "--allowedTools").split(",");
    expect(allow).toContain(`Read(/${cwd}/**)`);
    expect(allow).toContain("mcp__pairloop-helper");
  });

  it("scope: a read-only reviewer with a helper gets one --allowedTools holding Read, Grep, Glob and the helper", async () => {
    const { argv } = await run({ mcpConfigPath: "/x/mcp.json" }, false);
    expect(argv.filter((a) => a === "--allowedTools" || a.startsWith("--allowedTools="))).toEqual(["--allowedTools=Read,Grep,Glob,mcp__pairloop-helper"]);
    expect(argv).toContain("--mcp-config=/x/mcp.json");
  });

  it("scope: a workspace run gives claude-code read rules limited to the working folder", async () => {
    const { argv, cwd, base } = await run({}, true);
    const allow = after(argv, "--allowedTools").split(",");
    expect(allow).toContain(`Read(/${cwd}/**)`);
    expect(allow).toContain(`Read(/${join(base, "repo", "node_modules")}/**)`);
    expect(allow.every((r) => r.startsWith("Read(//"))).toBe(true);
    expect(allow).not.toContain("Read");
    expect(allow).not.toContain("Grep");
    expect(allow).not.toContain("Glob");
    expect(argv).not.toContain("--add-dir");
  });

  it("scope: a symlink that came with the repo (not a recorded link) gets no rule", async () => {
    const { argv, base } = await run({}, true, {
      prep: async (b, cwd) => { await mkdir(join(b, "elsewhere")); await symlink(join(b, "elsewhere"), join(cwd, "api", "docs")); },
    });
    const allow = after(argv, "--allowedTools");
    expect(allow).not.toContain("elsewhere");
    expect(allow).toContain(join(base, "repo", "node_modules"));
  });

  it("scope: a link to home, to the root or to a folder holding the working folder is refused with a note", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pairloop-scope-")));
    dirs.push(base);
    const cwd = join(base, "work");
    await mkdir(join(cwd, "api"), { recursive: true });
    await mkdir(join(base, "home"));
    await symlink(join(base, "home"), join(cwd, "api", "h"));
    await symlink("/", join(cwd, "api", "r"));
    await symlink(base, join(cwd, "api", "up"));
    const { roots, notes } = await workspaceReadRoots({ cwd, members: [{ name: "api", tree: join(cwd, "api"), links: ["h", "r", "up"] }] }, join(base, "home"));
    expect(roots).toEqual([cwd]);
    expect(notes).toHaveLength(3);
    expect(notes.join("\n")).toMatch(/will be refused/);
  });

  it("scope: a link to a file adds no rule", async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), "pairloop-scope-")));
    dirs.push(base);
    const cwd = join(base, "work");
    await mkdir(join(cwd, "api"), { recursive: true });
    await writeFile(join(base, "secret.env"), "x");
    await symlink(join(base, "secret.env"), join(cwd, "api", ".env"));
    const { roots, notes } = await workspaceReadRoots({ cwd, members: [{ name: "api", tree: join(cwd, "api"), links: [".env"] }] });
    expect(roots).toEqual([cwd]);
    expect(notes).toEqual([]);
  });

  it("scope: cursor-agent's read-only roles run in ask mode, whose answer carries the plan or findings, and edits run with --force", () => {
    const t = (mode: AgentTask["mode"]): AgentTask => ({ role: "planner", mode, cwd: "/w", runDir: "/r", promptFile: "/r/p.md", systemText: "", timeoutMs: 1000 });
    const cursor = PRESETS["cursor-agent"]!;
    const ro = cursor.argv(t("read_only"), rc(), "P");
    expect(ro.slice(ro.indexOf("--mode"), ro.indexOf("--mode") + 2)).toEqual(["--mode", "ask"]);
    expect(ro).not.toContain("plan");
    expect(ro).not.toContain("--force");
    const ed = cursor.argv(t("edit"), rc(), "P");
    expect(ed).toContain("--force");
    expect(ed).not.toContain("--mode");
  });

  it("scope: codex gets --skip-git-repo-check in a workspace run only; its single-repo argv is unchanged", () => {
    const t = (mode: AgentTask["mode"], members?: AgentTask["members"]): AgentTask => ({
      role: "implementer", mode, cwd: "/w", runDir: "/r", promptFile: "/r/p.md", systemText: "", timeoutMs: 1000, ...(members ? { members } : {}),
    });
    const codex = PRESETS.codex!;
    expect(codex.argv(t("read_only"), rc(), "")).toEqual(["exec", "--sandbox", "read-only", "-"]);
    expect(codex.argv(t("edit"), { ...rc(), model: "o4" }, "")).toEqual(["exec", "--sandbox", "workspace-write", "--model", "o4", "-"]);
    const members = [{ name: "api", tree: "/w/api", links: [] }];
    expect(codex.argv(t("read_only", members), rc(), "")).toEqual(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "-"]);
    expect(codex.argv(t("edit", members), { ...rc(), model: "o4" }, "")).toEqual(["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "--model", "o4", "-"]);
  });

  it("scope: a single-repo run's claude-code argv is unchanged", async () => {
    const { argv } = await run({}, false);
    expect(after(argv, "--allowedTools")).toBe("Read,Grep,Glob");
    expect(after(argv, "--disallowedTools")).toBe("Edit,Write,MultiEdit,NotebookEdit,Bash");
    const edit = await run({ mode: "edit", role: "implementer" }, false);
    expect(edit.argv).not.toContain("--allowedTools");
    expect(after(edit.argv, "--permission-mode")).toBe("acceptEdits");
  });

  it("scope: a read-only claude-code role in a workspace run still denies edits and Bash", async () => {
    const { argv } = await run({}, true);
    expect(after(argv, "--disallowedTools").split(",")).toEqual(["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"]);
    expect(after(argv, "--allowedTools")).not.toContain("Bash");
    expect(argv).not.toContain("--permission-mode");
  });

  it("scope: an edit role in a workspace run keeps acceptEdits and gets the same read scope, nothing wider", async () => {
    const { argv, cwd } = await run({ mode: "edit", role: "implementer" }, true);
    expect(after(argv, "--permission-mode")).toBe("acceptEdits");
    const allow = after(argv, "--allowedTools").split(",");
    expect(allow).toContain(`Read(/${cwd}/**)`);
    expect(allow.every((r) => r.startsWith("Read(//"))).toBe(true);
    expect(argv).not.toContain("--add-dir");
  });

  it("scope: a path with a space is one argv token with the rule inside it", async () => {
    const { argv, cwd } = await run({}, true, { workName: "my work" });
    const tok = after(argv, "--allowedTools");
    expect(tok).toContain(`Read(/${cwd}/**)`);
    expect(argv.filter((a) => a.includes("my work"))).toEqual([`--allowedTools=${tok}`]);
  });

  it("scope: a folder the rule can't hold is left out and one warning names it", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { argv, cwd } = await run({}, true, { workName: "w (1)" });
      expect(after(argv, "--allowedTools")).not.toContain("(1)");
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("w (1)"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(JSON.stringify(cwd));
      expect(lines[0]).toMatch(/reads there will be refused/);
    } finally {
      warn.mockRestore();
    }
  });

  it("scope: two runs in one process each warn once about the same refused link", async () => {
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const base = await realpath(await mkdtemp(join(tmpdir(), "pairloop-scope-")));
      dirs.push(base);
      const cwd = join(base, "work");
      await mkdir(join(cwd, "api"), { recursive: true });
      await symlink(base, join(cwd, "api", "up"));
      const promptFile = join(base, "prompt.md");
      await writeFile(promptFile, "p");
      const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo);
      const task = (runDir: string): AgentTask => ({
        role: "reviewer", mode: "read_only", cwd, runDir, promptFile, systemText: "", timeoutMs: 20000,
        members: [{ name: "api", tree: join(cwd, "api"), links: ["up"] }],
      });
      await agent.run(task(join(base, "runs", "a")));
      await agent.run(task(join(base, "runs", "a")));
      await agent.run(task(join(base, "runs", "b")));
      const lines = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("api/up"));
      expect(lines).toHaveLength(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("scope: readRules returns the roots it skipped", () => {
    expect(readRules(["/a/b (1)", "/a/c,d", "/a/e*", "/a/f\\g", "/a/ok dir", "/a/#x"], "linux")).toEqual({
      rules: ["Read(//a/ok dir/**)", "Read(//a/#x/**)"],
      skipped: ["/a/b (1)", "/a/c,d", "/a/e*", "/a/f\\g"],
    });
  });

  it("scope: on Windows a drive path is written the way Claude Code matches it", () => {
    expect(readRules(["C:\\Users\\a\\work", "\\\\srv\\share"], "win32")).toEqual({
      rules: ["Read(//c/Users/a/work/**)"],
      skipped: ["\\\\srv\\share"],
    });
  });
});
