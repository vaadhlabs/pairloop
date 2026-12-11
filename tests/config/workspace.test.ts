import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile, chmod, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { ConfigError, loadConfig, loadConfigWithWarnings, loadWorkspaceConfig, loadWorkspaceConfigWithWarnings, memberTests, memberWorktree, saveConfig } from "../../src/config/load.js";
import type { Workspace } from "../../src/workspace/file.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

const ROLES = ["roles:", ...["planner", "implementer", "reviewer"].map((r) => `  ${r}: { agent: claude-code }`)].join("\n");
const base = (extra = "") => `version: 1\n${ROLES}\n${extra}\n`;

/** A workspace of `website` and `strapi` (no git needed: nothing here runs git). `own` is each member's own config text. */
async function workspace(wsConfig: string, own: Record<string, string | null> = {}): Promise<Workspace> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wscfg-")));
  cleanups.push(() => rm(folder, { recursive: true, force: true }));
  const stateDir = join(folder, ".pairloop", "ws-site");
  await mkdir(stateDir, { recursive: true });
  await writeFile(join(stateDir, "config.yaml"), wsConfig);
  const members = ["website", "strapi"].map((name) => ({ name, repo: join(folder, name) }));
  for (const m of members) {
    await mkdir(join(m.repo, ".pairloop"), { recursive: true });
    const text = own[m.name];
    if (typeof text === "string") await writeFile(join(m.repo, ".pairloop", "config.yaml"), text);
  }
  return { file: join(folder, "site.code-workspace"), folder, stem: "site", stateDir, members, notes: [] };
}

describe("workspace config", () => {
  it("ws config: a member's own tests.command is used", async () => {
    const ws = await workspace(base(), { website: base("tests: { command: npm test }"), strapi: base() });
    const cfg = await loadWorkspaceConfig(ws);
    expect(await memberTests(ws, cfg, "website")).toEqual({ command: "npm test" });
    expect(await memberTests(ws, cfg, "strapi")).toEqual({ command: null });
  });

  it("ws config: a member with a missing or broken own config has no tests and a note, not an error", async () => {
    const ws = await workspace(base(), { website: "roles: [", strapi: null });
    const cfg = await loadWorkspaceConfig(ws);
    const a = await memberTests(ws, cfg, "website");
    const b = await memberTests(ws, cfg, "strapi");
    expect(a.command).toBeNull();
    expect(a.note).toMatch(/^website: its \.pairloop\/config\.yaml is invalid/);
    expect(b.command).toBeNull();
    expect(b.note).toMatch(/^strapi: no \.pairloop\/config\.yaml/);
  });

  it("ws config: tests.members overrides it, null turns it off", async () => {
    const ws = await workspace(base("tests:\n  members:\n    website: npx vitest run\n    strapi: null"), {
      website: base("tests: { command: npm test }"),
      strapi: base("tests: { command: npm run strapi-test }"),
    });
    const cfg = await loadWorkspaceConfig(ws);
    expect(await memberTests(ws, cfg, "website")).toEqual({ command: "npx vitest run" });
    expect(await memberTests(ws, cfg, "strapi")).toEqual({ command: null });
  });

  it("ws config: worktree.members link and setup override the defaults per member", async () => {
    const ws = await workspace(
      base("worktree:\n  link: [node_modules]\n  setup: npm ci\n  members:\n    strapi:\n      link: [node_modules, .cache]\n      setup: null\n    website:\n      setup: npm ci && npm run build"),
    );
    const cfg = await loadWorkspaceConfig(ws);
    expect(memberWorktree(cfg, "strapi")).toMatchObject({ link: ["node_modules", ".cache"], setup: null });
    expect(memberWorktree(cfg, "website")).toMatchObject({ link: ["node_modules"], setup: "npm ci && npm run build" });
    expect(memberWorktree(cfg, "other")).toMatchObject({ link: ["node_modules"], setup: "npm ci" });
  });

  it("ws config: an unknown member name is refused naming it", async () => {
    const ws = await workspace(base("tests:\n  members:\n    strpi: npm test\nworktree:\n  members:\n    webiste: { setup: npm ci }"));
    const err = await loadWorkspaceConfig(ws).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("tests.members.strpi");
    expect(err.message).toContain("worktree.members.webiste");
  });

  it("ws config: a member's link must be a list of strings", async () => {
    const ws = await workspace(base("worktree:\n  members:\n    strapi: { link: node_modules }"));
    const err = await loadWorkspaceConfig(ws).then(() => null, (e) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("worktree.members.strapi.link");
  });

  it("ws config: a missing workspace config says how to create it", async () => {
    const ws = await workspace(base());
    await rm(join(ws.stateDir, "config.yaml"));
    await expect(loadWorkspaceConfig(ws)).rejects.toThrow(/init --workspace/);
  });

  it("ws config: single-repo configs with the new keys absent load unchanged", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wscfg-")));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await mkdir(join(folder, ".pairloop"));
    await writeFile(join(folder, ".pairloop", "config.yaml"), base("tests: { command: npm test }\nworktree: { link: [node_modules] }"));
    const cfg = await loadConfig(folder);
    expect(cfg.tests).toEqual({ command: "npm test", timeout_s: 900, baseline: true, members: {} });
    expect(cfg.worktree).toEqual({ default: false, setup: null, link: ["node_modules"], members: {} });
  });

  it("ws config: a member config symlinked outside the repo is not read", async () => {
    const ws = await workspace(base(), { website: null });
    const outside = join(ws.folder, "outside.yaml");
    await writeFile(outside, base("tests: { command: SECRET-CMD }"));
    await symlink(outside, join(ws.members[0]!.repo, ".pairloop", "config.yaml"));
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r.command).toBeNull();
    expect(r.note).toMatch(/resolves outside the repo/);
    expect(r.note).not.toContain("SECRET");
  });

  it("ws config: a symlinked .pairloop folder pointing outside is not read", async () => {
    const ws = await workspace(base(), { website: null });
    const other = join(ws.folder, "elsewhere");
    await mkdir(other);
    await writeFile(join(other, "config.yaml"), base("tests: { command: SECRET-CMD }"));
    await rm(join(ws.members[0]!.repo, ".pairloop"), { recursive: true });
    await symlink(other, join(ws.members[0]!.repo, ".pairloop"));
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r).toMatchObject({ command: null, note: expect.stringMatching(/outside the repo/) });
  });

  it("ws config: an oversize member config is not parsed", async () => {
    const ws = await workspace(base(), { website: base("tests: { command: npm test }\n# " + "x".repeat(260 * 1024)) });
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r.command).toBeNull();
    expect(r.note).toMatch(/over 256 KB/);
  });

  it.skipIf(process.platform === "win32")("ws config: a member config that is a fifo is never opened", async () => {
    const ws = await workspace(base(), { website: null });
    execFileSync("mkfifo", [join(ws.members[0]!.repo, ".pairloop", "config.yaml")]);
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r).toMatchObject({ command: null, note: expect.stringMatching(/not a regular file/) });
  });

  it("ws config: a member config that is a folder is a note, not a throw", async () => {
    const ws = await workspace(base(), { website: null });
    await mkdir(join(ws.members[0]!.repo, ".pairloop", "config.yaml"));
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r.command).toBeNull();
    expect(r.note).toMatch(/not a regular file/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("ws config: an unreadable member config is a note", async () => {
    const ws = await workspace(base(), { website: base("tests: { command: npm test }") });
    const f = join(ws.members[0]!.repo, ".pairloop", "config.yaml");
    await chmod(f, 0o000);
    try {
      const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
      expect(r).toMatchObject({ command: null, note: expect.stringMatching(/EACCES/) });
    } finally {
      await chmod(f, 0o600);
    }
  });

  it("ws config: a YAML error's text stays out of the note", async () => {
    const ws = await workspace(base(), { website: "roles: [ LEAKED-TEXT\n" });
    const r = await memberTests(ws, await loadWorkspaceConfig(ws), "website");
    expect(r.note).toMatch(/is invalid/);
    expect(r.note).not.toContain("LEAKED");
  });

  it("ws config: an explicit null tests.command in a member is no tests, no note", async () => {
    const ws = await workspace(base(), { website: base("tests: { command: null }") });
    expect(await memberTests(ws, await loadWorkspaceConfig(ws), "website")).toEqual({ command: null });
  });

  it("ws config: memberWorktree returns no members map", async () => {
    const ws = await workspace(base("worktree: { members: { strapi: { setup: npm ci } } }"));
    expect(memberWorktree(await loadWorkspaceConfig(ws), "strapi")).toEqual({ default: false, setup: "npm ci", link: [] });
  });

  it("ws config: unknown keys come back as warnings", async () => {
    const ws = await workspace(base("bogus: 1"));
    const { warnings } = await loadWorkspaceConfigWithWarnings(ws);
    expect(warnings).toEqual([expect.stringContaining("ws-site/config.yaml: unknown key bogus")]);
  });

  it("ws config: saveConfig round-trips the members maps and keeps comments", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wscfg-")));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await mkdir(join(folder, ".pairloop"));
    await writeFile(join(folder, ".pairloop", "config.yaml"), base("# keep me\ntests: { command: npm test }"));
    const cfg = await loadConfig(folder);
    cfg.tests.members = { strapi: null, website: "npx vitest run" };
    cfg.worktree.members = { strapi: { link: ["node_modules"], setup: "npm ci" } };
    expect(await saveConfig(folder, cfg)).toEqual({ ok: true });
    const back = await loadConfig(folder);
    expect(back.tests.members).toEqual({ strapi: null, website: "npx vitest run" });
    expect(back.worktree.members).toEqual({ strapi: { link: ["node_modules"], setup: "npm ci" } });
    expect(await readFile(join(folder, ".pairloop", "config.yaml"), "utf8")).toContain("# keep me");
  });

  it("ws config: a single-repo config with members set warns they only apply to workspaces", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wscfg-")));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await mkdir(join(folder, ".pairloop"));
    await writeFile(join(folder, ".pairloop", "config.yaml"), base("tests: { members: { a: npm test } }"));
    const { warnings } = await loadConfigWithWarnings(folder);
    expect(warnings).toEqual([expect.stringMatching(/only apply to workspace runs/)]);
  });
});
