import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { runLoop } from "../../src/loop/orchestrator.js";
import { STARTER_RULES } from "../../src/rules/templates.js";
import { STATE_IGNORE } from "../../src/commands/init.js";
import { readStatus } from "../../src/run/store.js";
import { startUiServer } from "../../src/ui/server.js";
import type { Workspace } from "../../src/workspace/file.js";
import { makeWorkspace, WS_ROLES } from "../helpers/workspace.js";

const PLAN = `## Goal\nChange both.\n\n## Files\n- \`api/a.txt\`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- \`node -v\`\n\n## Difficulty\neasy\n`;
const ACCEPT = JSON.stringify({ verdict: "accept", summary: "ok", findings: [] });

let made: Awaited<ReturnType<typeof makeWorkspace>>;
let ws: Workspace;
let mine: string;
let ui: Awaited<ReturnType<typeof startUiServer>>;
let spawned: Array<[string, string | undefined]>;

async function start(opts: Parameters<typeof makeWorkspace>[0] = {}) {
  made = await makeWorkspace(opts);
  ws = made.ws;
  spawned = [];
  ui = await startUiServer(ws.folder, { workspace: ws, spawnWorker: (root, w) => (spawned.push([root, w?.file]), process.pid) });
}

beforeEach(async () => {
  mine = join(await realpath(await mkdtemp(join(tmpdir(), "pairloop-mine-"))), "pairloop");
  vi.stubEnv("PAIRLOOP_CONFIG_DIR", mine);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await ui?.close();
  await made?.cleanup();
  await rm(join(mine, ".."), { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${new URL(ui.url).origin}${path}`, {
    method,
    headers: { "x-pairloop-token": ui.token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
};

async function finished(writes: Record<string, string>): Promise<string> {
  const r = await runLoop(ws.folder, "change two repos", {
    agents: { planner: new FakeAgent([{ output: PLAN }]), implementer: new FakeAgent([{ write: writes }]), reviewer: new FakeAgent([{ output: ACCEPT }]), escalation: null },
    log: () => {},
    workspace: ws,
  });
  expect(r.exitCode).toBe(0);
  return r.runId;
}

describe("settings page for a workspace", () => {
  it("ws ui: rules tabs for personal, workspace and each member save to the right folder", async () => {
    await start();
    const s = await api("GET", "/api/state");
    expect(s.status).toBe(200);
    expect(s.json.levels.map((l: { id: string; title: string }) => [l.id, l.title])).toEqual([
      ["personal", "Personal"], ["workspace", "Workspace"], ["repo:api", "api"], ["repo:web", "web"],
    ]);
    expect(Object.keys(s.json.levels[0].rules).sort()).toEqual(["escalation", "implementer", "planner", "reviewer", "shared"]);

    const put = (name: string, level: string, text: string) => api("PUT", `/api/rules/${name}`, { level, text });
    // the personal folder doesn't exist yet: saving makes it
    expect((await put("shared", "personal", "mine\n")).json).toEqual({ text: "mine\n", tokens: 2 });
    expect(await readFile(join(mine, "rules", "shared.md"), "utf8")).toBe("mine\n");
    expect((await put("planner", "workspace", "whole product\n")).status).toBe(200);
    expect(await readFile(join(ws.stateDir, "rules", "planner.md"), "utf8")).toBe("whole product\n");
    expect((await put("shared", "repo:web", "web only\n")).status).toBe(200);
    expect(await readFile(join(ws.folder, "web", ".pairloop", "rules", "shared.md"), "utf8")).toBe("web only\n");
    // the save made web's .pairloop, so it gets init's run-state .gitignore; the rule itself is there to commit
    expect(await readFile(join(ws.folder, "web", ".pairloop", ".gitignore"), "utf8")).toBe(STATE_IGNORE);
    expect(existsSync(join(ws.folder, "web", ".gitignore"))).toBe(false);
    expect((await execa("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: join(ws.folder, "web") })).stdout).toBe("?? .pairloop/.gitignore\n?? .pairloop/rules/shared.md");
    expect((await put("planner", "repo:web", "web planner\n")).status).toBe(200);
    expect(await readFile(join(ws.folder, "web", ".pairloop", ".gitignore"), "utf8")).toBe(STATE_IGNORE);
    expect(existsSync(join(ws.folder, "api", ".pairloop"))).toBe(false);
    expect(existsSync(join(ws.folder, "api", ".gitignore"))).toBe(false);
    expect(existsSync(join(ws.folder, ".pairloop", "rules"))).toBe(false);

    const after = (await api("GET", "/api/state")).json.levels;
    expect(after[0].rules.shared.text).toBe("mine\n");
    expect(after[1].rules.planner.text).toBe("whole product\n");
    expect(after[3].rules.shared.text).toBe("web only\n");
    expect(after[2].rules.shared.text).toBe("");

    const reset = await api("POST", "/api/rules/shared/reset", { level: "repo:web" });
    expect(reset.json.text).toBe(STARTER_RULES.shared);
    expect(await readFile(join(ws.folder, "web", ".pairloop", "rules", "shared.md"), "utf8")).toBe(STARTER_RULES.shared);

    expect((await put("shared", "repo:nope", "x")).status).toBe(404);
    expect((await put("shared", "", "x")).status).toBe(404);
    expect((await put("nope", "workspace", "x")).status).toBe(404);
  });

  it("ws ui: saving a member's rules where its .pairloop already exists leaves its .gitignore files alone", async () => {
    await start();
    await mkdir(join(ws.folder, "api", ".pairloop"));
    expect((await api("PUT", "/api/rules/shared", { level: "repo:api", text: "api\n" })).status).toBe(200);
    expect(existsSync(join(ws.folder, "api", ".gitignore"))).toBe(false);
    expect(existsSync(join(ws.folder, "api", ".pairloop", ".gitignore"))).toBe(false);
  });

  it("ws ui: a member's rules are never written through a link out of its repo, nor into a repo that is gone", async () => {
    await start();
    const outside = await realpath(await mkdtemp(join(tmpdir(), "pairloop-outside-")));
    try {
      await symlink(outside, join(ws.folder, "api", ".pairloop"));
      const r = await api("PUT", "/api/rules/shared", { level: "repo:api", text: "escape\n" });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/outside/);
      expect(existsSync(join(outside, "rules"))).toBe(false);

      await mkdir(join(ws.folder, "web", ".pairloop", "rules"), { recursive: true });
      await writeFile(join(outside, "secret.md"), "secret\n");
      await symlink(join(outside, "secret.md"), join(ws.folder, "web", ".pairloop", "rules", "shared.md"));
      expect((await api("PUT", "/api/rules/shared", { level: "repo:web", text: "over\n" })).status).toBe(400);
      expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("secret\n");
      // and the page never shows the linked file's text
      const levels = (await api("GET", "/api/state")).json.levels;
      expect(levels[3].rules.shared.text).toBe("");
      expect(levels[3].notes.join("\n")).toMatch(/resolves outside/);

      await rm(join(ws.folder, "web"), { recursive: true, force: true });
      const gone = await api("PUT", "/api/rules/planner", { level: "repo:web", text: "x\n" });
      expect(gone.status).toBe(400);
      expect(gone.json.error).toMatch(/web/);
      expect(existsSync(join(ws.folder, "web"))).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("ws ui: the Workspace level is never read or written through a link out of its state folder", async () => {
    await start();
    const outside = await realpath(await mkdtemp(join(tmpdir(), "pairloop-outside-")));
    try {
      // a linked file
      await mkdir(join(ws.stateDir, "rules"), { recursive: true });
      await writeFile(join(outside, "secret.md"), "secret text\n");
      await symlink(join(outside, "secret.md"), join(ws.stateDir, "rules", "shared.md"));
      let r = await api("PUT", "/api/rules/shared", { level: "workspace", text: "over\n" });
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/outside/);
      expect(await readFile(join(outside, "secret.md"), "utf8")).toBe("secret text\n");
      let levels = (await api("GET", "/api/state")).json.levels;
      expect(levels[1].rules.shared.text).toBe("");
      expect(levels[1].notes.join("\n")).toMatch(/resolves outside/);
      expect(JSON.stringify(levels)).not.toContain("secret text");

      // a linked folder
      await rm(join(ws.stateDir, "rules"), { recursive: true, force: true });
      await writeFile(join(outside, "planner.md"), "outside planner\n");
      await symlink(outside, join(ws.stateDir, "rules"));
      r = await api("PUT", "/api/rules/shared", { level: "workspace", text: "over\n" });
      expect(r.status).toBe(400);
      expect(existsSync(join(outside, "shared.md"))).toBe(false);
      levels = (await api("GET", "/api/state")).json.levels;
      expect(levels[1].rules.planner.text).toBe("");
      expect(JSON.stringify(levels)).not.toContain("outside planner");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("ws ui: a personal folder the page makes is readable only by you", async () => {
    await start();
    expect((await api("PUT", "/api/rules/shared", { level: "personal", text: "mine\n" })).status).toBe(200);
    const { stat } = await import("node:fs/promises");
    expect((await stat(join(mine, "rules"))).mode & 0o777).toBe(0o700);
    expect((await stat(mine)).mode & 0o777).toBe(0o700);
  });

  it("ws ui: members list shows a skipped folder's note", async () => {
    await start({ extra: ["notes"] });
    await writeFile(join(ws.folder, "web", "dirty.txt"), "x\n");
    await mkdir(join(ws.folder, "api", ".pairloop"), { recursive: true });
    await writeFile(join(ws.folder, "api", ".pairloop", "config.yaml"), [...WS_ROLES, "tests: { command: node -v }", ""].join("\n"));
    const s = (await api("GET", "/api/state")).json;
    expect(s.workspace.file).toBe(ws.file);
    expect(s.workspace.notes).toEqual(["skipped notes: not a git repository"]);
    expect(s.workspace.members).toMatchObject([
      { name: "api", repo: join(ws.folder, "api"), clean: true, tests: { command: "node -v" } },
      { name: "web", repo: join(ws.folder, "web"), clean: false, tests: { command: null } },
    ]);
    expect(s.workspace.members[0].branch).toMatch(/^(main|master)$/);
    expect(s.workspace.members[1].tests.note).toMatch(/no \.pairloop\/config\.yaml/);
    // Roles and Loop edit the workspace's own config
    expect(s.config.roles.planner.agent).toBe("claude-code");
    const saved = await api("PUT", "/api/config", { ...s.config, tests: { ...s.config.tests, members: { web: "npm test" } } });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(await readFile(join(ws.stateDir, "config.yaml"), "utf8")).toMatch(/web: npm test/);
    expect(existsSync(join(ws.folder, ".pairloop", "config.yaml"))).toBe(false);
    const bad = await api("PUT", "/api/config", { ...s.config, tests: { ...s.config.tests, members: { nope: "x" } } });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.json)).toContain("tests.members.nope");
  });

  it("ws ui: apply one member from run detail", async () => {
    await start();
    const id = await finished({ "api/a.txt": "a\n", "web/w.txt": "w\n" });
    const runs = (await api("GET", "/api/state")).json.runs;
    expect(runs).toMatchObject([{ id, state: "accepted", members: ["api", "web"] }]);
    await writeFile(join(ws.stateDir, "runs", id, "tests-1-web.txt"), "web output\n");
    const detail = await api("GET", `/api/runs/${id}`);
    expect(detail.status).toBe(200);
    expect(detail.json.files["tests-1-web.txt"]).toBe("web output\n");
    expect(detail.json.members).toMatchObject([{ name: "api", applied: false }, { name: "web", applied: false }]);
    expect(detail.json.members[0].changes).toContain("a.txt");
    expect(detail.json.members[1].changes).toContain("w.txt");

    const one = await api("POST", `/api/runs/${id}/apply`, { only: "api" });
    expect(one.status, JSON.stringify(one.json)).toBe(200);
    expect(await readFile(join(ws.folder, "api", "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(join(ws.folder, "web", "w.txt"))).toBe(false);
    const status = await readStatus(join(ws.stateDir, "runs", id));
    expect(status.applied).toEqual(["api"]);
    expect((await api("GET", `/api/runs/${id}`)).json.members).toMatchObject([{ name: "api", applied: true }, { name: "web", applied: false }]);

    expect((await api("POST", `/api/runs/${id}/apply`, { only: "nope" })).status).toBe(400);
    const rest = await api("POST", `/api/runs/${id}/apply`);
    expect(rest.status, JSON.stringify(rest.json)).toBe(200);
    expect(await readFile(join(ws.folder, "web", "w.txt"), "utf8")).toBe("w\n");

    const other = await finished({ "api/b.txt": "b\n" });
    expect((await api("POST", `/api/runs/${other}/discard`)).status).toBe(200);
    expect((await readStatus(join(ws.stateDir, "runs", other))).state).toBe("discarded");
  });

  it("ws ui: a test output file is listed for any member name, and nothing else that only looks like one", async () => {
    // a member name can't hold a space (it is a folder name); dots and dashes are the odd characters left
    await start({ entries: [{ path: "api", name: "my-api.v2" }, { path: "web" }] });
    const id = await finished({ "my-api.v2/a.txt": "a\n" });
    const dir = join(ws.stateDir, "runs", id);
    await writeFile(join(dir, "tests-1-my-api.v2.txt"), "dotted\n");
    await writeFile(join(dir, "tests-1-other thing.txt"), "not a member\n");
    await writeFile(join(dir, "result-api.patch"), "x");
    const files = (await api("GET", `/api/runs/${id}`)).json.files;
    expect(files["tests-1-my-api.v2.txt"]).toBe("dotted\n");
    expect(files).not.toHaveProperty("tests-1-other thing.txt");
  });

  it("ws ui: the queue and Start working use the workspace; changes still need the token", async () => {
    await start();
    const added = await api("POST", "/api/queue", { prompt: "change both repos" });
    expect(added.status).toBe(200);
    expect(existsSync(join(ws.stateDir, "queue", `${added.json.item.id}.json`))).toBe(true);
    expect((await api("GET", "/api/queue")).json.items).toHaveLength(1);
    expect((await api("POST", "/api/queue/work")).status).toBe(200);
    expect(spawned).toEqual([[ws.folder, ws.file]]);
    const origin = new URL(ui.url).origin;
    for (const [method, path] of [["PUT", "/api/rules/shared"], ["POST", "/api/runs/x/apply"], ["PUT", "/api/config"]] as const) {
      const r = await fetch(`${origin}${path}`, { method, headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "personal", text: "x" }) });
      expect(r.status, path).toBe(403);
    }
    expect(existsSync(join(mine, "rules"))).toBe(false);
  });
});
