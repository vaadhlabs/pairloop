import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm, symlink, chmod } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DIR } from "../../src/constants.js";
import { loadRules, singleRepoSources, MAX_RULE_FILE_BYTES, type RuleSources } from "../../src/rules/load.js";
import { personalRulesDir } from "../../src/rules/personal.js";
import { STARTER_RULES, RULE_NAMES } from "../../src/rules/templates.js";

const roots: string[] = [];
async function setup(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "pairloop-rules-"));
  roots.push(root);
  await mkdir(join(root, DIR, "rules"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await writeFile(join(root, DIR, "rules", `${name}.md`), body);
  }
  return root;
}
/** Sources for a single repo, with a personal folder that is empty (or missing) unless a test fills it. */
function only(root: string, personal?: string): RuleSources {
  return { personal: personal ?? join(root, "no-personal"), repos: [{ name: "", dir: join(root, DIR, "rules") }] };
}
async function folderWith(files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pairloop-rules-lvl-"));
  roots.push(dir);
  for (const [name, body] of Object.entries(files)) await writeFile(join(dir, `${name}.md`), body);
  return dir;
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

describe("rules", () => {
  it("combines shared and role", async () => {
    const root = await setup({ shared: "SHARED TEXT", implementer: "IMPL TEXT" });
    const r = await loadRules(only(root), "implementer", 1000);
    expect(r.text).toBe("SHARED TEXT\n\nIMPL TEXT");
    expect(r.tokens).toBe(Math.ceil(r.text.length / 4));
    expect(r.warning).toBeUndefined();
  });

  it("role gets only its own file", async () => {
    const root = await setup({ shared: "S", implementer: "IMPL", reviewer: "REVIEWER ONLY" });
    const r = await loadRules(only(root), "implementer", 1000);
    expect(r.text).toContain("IMPL");
    expect(r.text).not.toContain("REVIEWER ONLY");
  });

  it("missing files give empty text, no throw", async () => {
    const root = await mkdtemp(join(tmpdir(), "pairloop-rules-"));
    roots.push(root);
    expect(await loadRules(only(root), "planner", 100)).toEqual({ text: "", tokens: 0, notes: [] });
    const justPlanner = await setup({ planner: "P" });
    expect((await loadRules(only(justPlanner), "planner", 100)).text).toBe("P");
  });

  it("warning when over budget", async () => {
    const root = await setup({ shared: "a".repeat(400), reviewer: "b".repeat(400) });
    const r = await loadRules(only(root), "reviewer", 100);
    expect(r.tokens).toBeGreaterThan(100);
    expect(r.warning).toContain("shared.md");
    expect(r.warning).toContain("reviewer.md");
    expect(r.warning).toContain(String(r.tokens));
  });

  it("personal folder follows XDG_CONFIG_HOME, ~/.config and APPDATA", () => {
    expect(personalRulesDir({ XDG_CONFIG_HOME: "/x/cfg" }, "linux", "/h")).toBe(join("/x/cfg", "pairloop", "rules"));
    expect(personalRulesDir({}, "darwin", "/h")).toBe(join("/h", ".config", "pairloop", "rules"));
    expect(personalRulesDir({ XDG_CONFIG_HOME: "" }, "linux", "/h")).toBe(join("/h", ".config", "pairloop", "rules"));
    expect(personalRulesDir({ APPDATA: "C:\\Users\\a\\AppData\\Roaming" }, "win32", "C:\\Users\\a")).toBe("C:\\Users\\a\\AppData\\Roaming\\pairloop\\rules");
  });

  it("only repo rules gives exactly today's text", async () => {
    const root = await setup({ shared: "SHARED TEXT\n", implementer: "IMPL TEXT\n\n" });
    const empty = await folderWith({});
    const missing = await loadRules(only(root), "implementer", 1000);
    const blank = await loadRules(only(root, empty), "implementer", 1000);
    const withBlankFile = await loadRules(only(root, await folderWith({ shared: "  \n" })), "implementer", 1000);
    for (const r of [missing, blank, withBlankFile]) {
      expect(r).toEqual({ text: "SHARED TEXT\n\nIMPL TEXT", tokens: Math.ceil("SHARED TEXT\n\nIMPL TEXT".length / 4), notes: [] });
    }
  });

  it("a single-repo run picks up personal rules", async () => {
    const root = await setup({ shared: "REPO" });
    const personal = await folderWith({ shared: "MINE", reviewer: "NOT FOR IMPLEMENTER" });
    const r = await loadRules(only(root, personal), "implementer", 1000);
    expect(r.text).toBe("## Your rules\n\nMINE\n\n## Rules for this repo\n\nREPO");
    const alone = await loadRules({ personal, repos: [{ name: "", dir: join(root, "none") }] }, "implementer", 1000);
    expect(alone.text).toBe("MINE");
  });

  it("personal, workspace and two repos come in that order with headings", async () => {
    const personal = await folderWith({ shared: "P-SHARED", planner: "P-PLAN" });
    const workspace = await folderWith({ shared: "W-SHARED" });
    const a = await folderWith({ planner: "A-PLAN" });
    const b = await folderWith({ shared: "B-SHARED" });
    const r = await loadRules({ personal, workspace, repos: [{ name: "api", dir: a }, { name: "web", dir: b }] }, "planner", 1000);
    expect(r.text).toBe(
      "## Your rules\n\nP-SHARED\n\nP-PLAN\n\n## Workspace rules\n\nW-SHARED\n\n## Rules for api\n\nA-PLAN\n\n## Rules for web\n\nB-SHARED",
    );
  });

  it("over the budget warns and names the largest level", async () => {
    const personal = await folderWith({ shared: "a".repeat(40) });
    const workspace = await folderWith({ shared: "b".repeat(40) });
    const big = await folderWith({ shared: "c".repeat(400) });
    const r = await loadRules({ personal, workspace, repos: [{ name: "api", dir: big }] }, "planner", 50);
    expect(r.warning).toContain("over the 50 limit");
    expect(r.warning).toContain("largest level is \"Rules for api\"");
  });

  it("a relative XDG_CONFIG_HOME or APPDATA is ignored; unset APPDATA falls back", () => {
    expect(personalRulesDir({ XDG_CONFIG_HOME: "rel/cfg" }, "linux", "/h")).toBe(join("/h", ".config", "pairloop", "rules"));
    expect(personalRulesDir({ APPDATA: "rel" }, "win32", "C:\\Users\\a")).toBe("C:\\Users\\a\\AppData\\Roaming\\pairloop\\rules");
    expect(personalRulesDir({}, "win32", "C:\\Users\\a")).toBe("C:\\Users\\a\\AppData\\Roaming\\pairloop\\rules");
  });

  it("PAIRLOOP_CONFIG_DIR wins when absolute and is ignored when relative", () => {
    expect(personalRulesDir({ PAIRLOOP_CONFIG_DIR: "/c", XDG_CONFIG_HOME: "/x" }, "linux", "/h")).toBe(join("/c", "rules"));
    expect(personalRulesDir({ PAIRLOOP_CONFIG_DIR: "c", XDG_CONFIG_HOME: "/x" }, "linux", "/h")).toBe(join("/x", "pairloop", "rules"));
    expect(personalRulesDir({ PAIRLOOP_CONFIG_DIR: "C:\\c", APPDATA: "C:\\a" }, "win32", "C:\\h")).toBe("C:\\c\\rules");
  });

  it("tests never see the real personal folder: the setup file points it at an empty temp folder", async () => {
    const fake = await mkdtemp(join(tmpdir(), "pairloop-fakehome-"));
    roots.push(fake);
    await mkdir(join(fake, ".config", "pairloop", "rules"), { recursive: true });
    await writeFile(join(fake, ".config", "pairloop", "rules", "shared.md"), "LEAKED FROM HOME");
    const saved = { HOME: process.env.HOME, XDG: process.env.XDG_CONFIG_HOME, APPDATA: process.env.APPDATA };
    process.env.HOME = fake;
    process.env.XDG_CONFIG_HOME = join(fake, ".config");
    try {
      const root = await setup({ shared: "REPO" });
      const r = await loadRules(singleRepoSources(root), "planner", 1000);
      expect(r.text).toBe("REPO");
      expect(r.personalFrom).toBeUndefined();
    } finally {
      for (const [k, v] of [["HOME", saved.HOME], ["XDG_CONFIG_HOME", saved.XDG]] as const) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("a personal file that is a folder is skipped with a warning, not a throw", async () => {
    const root = await setup({ shared: "REPO" });
    const personal = await folderWith({});
    await mkdir(join(personal, "shared.md"));
    const r = await loadRules(only(root, personal), "planner", 1000);
    expect(r.text).toBe("REPO");
    expect(r.notes).toEqual([`skipped ${join(personal, "shared.md")}: not a file`]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable personal file is skipped with its reason", async () => {
    const root = await setup({ shared: "REPO" });
    const personal = await folderWith({ shared: "SECRET", planner: "OK" });
    await chmod(join(personal, "shared.md"), 0o000);
    try {
      const r = await loadRules(only(root, personal), "planner", 1000);
      expect(r.text).toBe("## Your rules\n\nOK\n\n## Rules for this repo\n\nREPO");
      expect(r.notes).toEqual([`skipped ${join(personal, "shared.md")}: EACCES`]);
    } finally {
      await chmod(join(personal, "shared.md"), 0o600);
    }
  });

  it.skipIf(process.platform === "win32")("a workspace rule file or folder that links out of the state folder is skipped", async () => {
    const state = await folderWith({});
    const outside = await folderWith({ shared: "OUTSIDE", planner: "OUTSIDE-P" });
    await mkdir(join(state, "rules"));
    await symlink(join(outside, "shared.md"), join(state, "rules", "shared.md"));
    const file = await loadRules({ personal: join(state, "none"), workspace: join(state, "rules"), workspaceWithin: state, repos: [] }, "planner", 1000);
    expect(file.text).toBe("");
    expect(file.notes.join("\n")).toMatch(/resolves outside/);
    const linkedDir = await folderWith({});
    await symlink(outside, join(linkedDir, "rules"));
    const dir = await loadRules({ personal: join(state, "none"), workspace: join(linkedDir, "rules"), workspaceWithin: linkedDir, repos: [] }, "planner", 1000);
    expect(dir.text).toBe("");
    expect(dir.notes.length).toBe(2);
  });

  it("a bad workspace file is skipped too", async () => {
    const workspace = await folderWith({});
    await mkdir(join(workspace, "planner.md"));
    const r = await loadRules({ personal: join(workspace, "none"), workspace, repos: [] }, "planner", 1000);
    expect(r.text).toBe("");
    expect(r.notes).toHaveLength(1);
  });

  it("a symlinked personal file is read; one over 256 KB is skipped with a warning", async () => {
    const root = await setup({ shared: "REPO" });
    const real = await folderWith({ linked: "VIA LINK", big: "x".repeat(MAX_RULE_FILE_BYTES + 1) });
    const personal = await folderWith({});
    await symlink(join(real, "linked.md"), join(personal, "shared.md"));
    await symlink(join(real, "big.md"), join(personal, "planner.md"));
    const r = await loadRules(only(root, personal), "planner", 1000);
    expect(r.text).toBe("## Your rules\n\nVIA LINK\n\n## Rules for this repo\n\nREPO");
    expect(r.notes).toEqual([`skipped ${join(personal, "planner.md")}: ${Math.ceil((MAX_RULE_FILE_BYTES + 1) / 1024)} KB is over the 256 KB limit for a rule file`]);
    expect(r.personalFrom).toBe(personal);
  });

  it("the over-budget warning doesn't say shared.md plus role.md when several levels contribute", async () => {
    const personal = await folderWith({ shared: "a".repeat(400) });
    const repo = await folderWith({ shared: "b".repeat(40) });
    const r = await loadRules({ personal, repos: [{ name: "api", dir: repo }] }, "planner", 50);
    expect(r.warning).not.toContain("shared.md plus");
    expect(r.warning).toContain('largest level is "Your rules"');
  });

  it("starters are each under 600 tokens", () => {
    expect(Object.keys(STARTER_RULES).sort()).toEqual([...RULE_NAMES].sort());
    for (const [name, text] of Object.entries(STARTER_RULES)) {
      expect(Math.ceil(text.length / 4), name).toBeLessThan(600);
    }
  });

  it("starters ask only for what every agent can do", () => {
    // a read-only reviewer can't run anything; an endpoint implementer can't run tests
    expect(STARTER_RULES.reviewer).not.toMatch(/run the code/i);
    expect(STARTER_RULES.reviewer).toContain("read the code and the test output");
    expect(STARTER_RULES.implementer).toContain("Write or update tests");
    expect(STARTER_RULES.implementer).not.toMatch(/, run them,/);
    expect(STARTER_RULES.implementer).toContain("If you can run them");
    expect(STARTER_RULES.escalation).toContain("Finish the task, starting from the findings");
  });
});
