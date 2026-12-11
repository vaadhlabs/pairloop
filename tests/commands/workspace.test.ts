import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { STATE_IGNORE, initWorkspaceCommand } from "../../src/commands/init.js";
import { existsSync } from "node:fs";
import { workspaceNewCommand, workspaceShowCommand } from "../../src/commands/workspace.js";
import { readWorkspace } from "../../src/workspace/file.js";
import { RULE_NAMES } from "../../src/rules/templates.js";
import { makeRepo } from "../helpers/repo.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});
const none = { agents: async () => [] as string[], endpoints: async () => [] };
const logs = () => {
  const spy = vi.spyOn(console, "log").mockImplementation(() => {});
  return () => spy.mock.calls.map((c) => String(c[0]));
};
async function folder() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wscmd-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function gitIn(dir: string) {
  await mkdir(dir, { recursive: true });
  const git = (...a: string[]) => execa("git", a, { cwd: dir });
  await git("init", "-q", "-b", "main");
  await git("config", "user.name", "T");
  await git("config", "user.email", "t@example.com");
  await git("config", "commit.gpgsign", "false");
  await writeFile(join(dir, "f.txt"), "x\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "init");
}

describe("workspace commands", () => {
  it("workspace new: writes a file any editor opens (relative paths) and refuses to overwrite", async () => {
    const root = await folder();
    await gitIn(join(root, "strapi"));
    await gitIn(join(root, "site/web"));
    logs();
    await workspaceNewCommand(root, "shop", ["strapi", join(root, "site/web")], { detectors: none });
    const json = JSON.parse(await readFile(join(root, "shop.code-workspace"), "utf8"));
    expect(json.folders).toEqual([{ path: "strapi" }, { path: "site/web" }]);
    const state = join(root, ".pairloop", "ws-shop");
    expect(await readFile(join(state, "config.yaml"), "utf8")).toContain("version: 1");
    for (const n of RULE_NAMES) expect((await readdir(join(state, "rules"))).includes(`${n}.md`)).toBe(true);
    // nothing written inside the member repos
    expect(await readdir(join(root, "strapi"))).not.toContain(".pairloop");
    await expect(workspaceNewCommand(root, "shop", ["strapi"], { detectors: none })).rejects.toThrow(/already exists/);
    await expect(workspaceNewCommand(root, "other", ["nope"], { detectors: none })).rejects.toThrow(/not a folder/);
    await mkdir(join(root, "plain"));
    await expect(workspaceNewCommand(root, "other", ["plain"], { detectors: none })).rejects.toThrow(/top level of a git repository/);
  });

  it("workspace new: a refused workspace leaves no file behind, so a retry works", async () => {
    const root = await folder();
    await gitIn(join(root, "a/app"));
    await gitIn(join(root, "b/app"));
    logs();
    await expect(workspaceNewCommand(root, "shop", ["a/app", "b/app"], { detectors: none })).rejects.toThrow(/both called "app"/);
    await expect(workspaceNewCommand(root, "shop", ["a/app", "a/app"], { detectors: none })).rejects.toThrow(/listed twice/);
    expect(await readdir(root)).not.toContain("shop.code-workspace");
    await workspaceNewCommand(root, "shop", ["a/app"], { detectors: none });
    expect(await readdir(root)).toContain("shop.code-workspace");
    for (const bad of ["x.code-workspace", "a/b", "", ".."]) {
      await expect(workspaceNewCommand(root, bad, ["a/app"], { detectors: none })).rejects.toThrow(/can't be a workspace name/);
    }
  });

  it("workspace show: lists members, branch, clean or not, and the notes", async () => {
    const root = await folder();
    await gitIn(join(root, "a"));
    await gitIn(join(root, "b"));
    await mkdir(join(root, "docs"));
    await writeFile(join(root, "b", "dirty.txt"), "y\n");
    // a member whose only change is init's .pairloop/ line is clean
    await writeFile(join(root, "a", ".gitignore"), ".pairloop/\n");
    await writeFile(join(root, "w.code-workspace"), '{"folders":[{"path":"a"},{"path":"b","name":"bee"},{"path":"docs"}]}');
    const out = logs();
    const home = join(root, "cfg");
    await mkdir(join(home, "pairloop", "rules"), { recursive: true });
    await writeFile(join(home, "pairloop", "rules", "shared.md"), "mine");
    await mkdir(join(root, "b", ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, "b", ".pairloop", "rules", "shared.md"), "bee rules");
    await workspaceShowCommand(root, undefined, { XDG_CONFIG_HOME: home });
    expect(out()).toEqual([
      `workspace  ${join(root, "w.code-workspace")}`,
      `state      ${join(root, ".pairloop", "ws-w")}`,
      `a  ${join(root, "a")}  main  clean`,
      `bee  ${join(root, "b")}  main  changed`,
      `rules personal  ${join(home, "pairloop", "rules")}  has files`,
      `rules workspace  ${join(root, ".pairloop", "ws-w", "rules")}  empty`,
      `rules a  ${join(root, "a", ".pairloop", "rules")}  empty`,
      `rules bee  ${join(root, "b", ".pairloop", "rules")}  has files`,
      "skipped docs: not a git repository",
    ]);
  });

  it("workspace show: a rules folder holding only other files is empty; an unreadable one says so", async () => {
    const root = await folder();
    await gitIn(join(root, "a"));
    await mkdir(join(root, "a", ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, "a", ".pairloop", "rules", "notes.md"), "x");
    await writeFile(join(root, "a", ".pairloop", "rules", "reviewer.md"), "x");
    await writeFile(join(root, "w.code-workspace"), '{"folders":[{"path":"a"}]}');
    await writeFile(join(root, "cfg"), "a file where the personal folder's parent should be");
    const out = logs();
    await workspaceShowCommand(root, undefined, { PAIRLOOP_CONFIG_DIR: join(root, "cfg", "x") });
    const lines = out();
    expect(lines.find((l) => l.startsWith("rules personal"))).toMatch(/unreadable \(ENOTDIR\)$/);
    expect(lines.find((l) => l.startsWith("rules a"))).toMatch(/has files$/);
  });

  it("init --workspace: writes config and rules in the state folder and nothing in member repos", async () => {
    const root = await folder();
    await gitIn(join(root, "a"));
    await writeFile(join(root, "w.code-workspace"), '{"folders":[{"path":"a"}]}');
    const out = logs();
    const ws = await readWorkspace(join(root, "w.code-workspace"));
    await initWorkspaceCommand(ws, { detectors: none });
    expect(out()).toContain("wrote .pairloop/ws-w/config.yaml");
    expect(await readFile(join(ws.stateDir, "config.yaml"), "utf8")).toMatch(/command: null/);
    expect((await readdir(join(ws.stateDir, "rules"))).sort()).toEqual(RULE_NAMES.map((n) => `${n}.md`).sort());
    expect(await readdir(join(root, "a"), { recursive: true }).then((l) => l.filter((p) => p.includes(".pairloop")))).toEqual([]);
    expect((await execa("git", ["status", "--porcelain"], { cwd: join(root, "a") })).stdout).toBe("");
    // a second run keeps what is there
    await initWorkspaceCommand(ws, { detectors: none });
    expect(out()).toContain("kept .pairloop/ws-w/config.yaml (exists)");
    // the run-state .gitignore beside the workspace file is written once; with no repo around it there is nothing to commit
    expect(out().filter((l) => l.includes(".gitignore"))).toEqual(["wrote .pairloop/.gitignore"]);
    expect(out().some((l) => l.startsWith("commit "))).toBe(false);
  });

  it("init --workspace: the state folder's run state is ignored by .pairloop/.gitignore beside the workspace file; the enclosing repo's .gitignore is left alone", async () => {
    const r = await makeRepo();
    cleanups.push(r.cleanup);
    await gitIn(join(r.root, "docs/repo-a"));
    await mkdir(join(r.root, "docs"), { recursive: true });
    await writeFile(join(r.root, "docs", "w.code-workspace"), '{"folders":[{"path":"repo-a"}]}');
    const out = logs();
    const ws = await readWorkspace(join(r.root, "docs", "w.code-workspace"));
    await initWorkspaceCommand(ws, { detectors: none });
    expect(existsSync(join(r.root, ".gitignore"))).toBe(false);
    expect(await readFile(join(r.root, "docs", ".pairloop", ".gitignore"), "utf8")).toBe(STATE_IGNORE);
    expect(out()).toContain("wrote .pairloop/.gitignore");
    expect(out()).toContain("commit .pairloop/ (ws-w/config.yaml, ws-w/rules/ and .gitignore) so your team gets the same setup");
    await mkdir(join(ws.stateDir, "runs", "r1"), { recursive: true });
    await writeFile(join(ws.stateDir, "runs", "r1", "status.json"), "{}");
    const st = (await execa("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: r.root })).stdout;
    expect(st).toContain("docs/.pairloop/ws-w/config.yaml");
    expect(out().at(-1)).toBe(`Next: pairloop doctor --workspace ${ws.file} checks each tool; then pairloop --workspace ${ws.file} "what you want built". From Cursor or Claude Code: pairloop install cursor (or claude).`);
    expect(st).not.toContain("runs/");
  });
});
