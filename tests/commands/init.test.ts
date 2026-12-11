import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { initCommand } from "../../src/commands/init.js";
import { loadConfig } from "../../src/config/load.js";
import { makeRepo } from "../helpers/repo.js";
import { RULE_NAMES } from "../../src/rules/templates.js";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const c of cleanups.splice(0)) await c();
});
async function repo() {
  const r = await makeRepo();
  cleanups.push(r.cleanup);
  return r.root;
}
const none = { agents: async () => [] as string[], endpoints: async () => [] };
const quiet = () => vi.spyOn(console, "log").mockImplementation(() => {});

describe("init", () => {
  it("init: writes a loadable config, the five rules and reports each file", async () => {
    const root = await repo();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
    const log = quiet();
    await initCommand(root, { detectors: none });
    const cfg = await loadConfig(root);
    expect(cfg.tests.command).toBe("npm test");
    for (const n of RULE_NAMES) expect(await readFile(join(root, ".pairloop", "rules", `${n}.md`), "utf8")).toContain("rules");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("wrote .pairloop/config.yaml");
    expect(lines).toContain("wrote .pairloop/rules/shared.md");
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).toMatch(/^\s*#/m);
  });

  it("init: --endpoint uses that server for the endpoint roles and lists its model", async () => {
    const root = await repo();
    const port = await new Promise<number>((resolve) => {
      const server = createServer((req, res) => res.end(JSON.stringify(req.url === "/v1/models" ? { data: [{ id: "qwen3.8-27b" }] } : {})));
      server.listen(0, "127.0.0.1", () => resolve((server.address() as { port: number }).port));
      cleanups.push(() => new Promise((r) => server.close(() => r())));
    });
    quiet();
    await initCommand(root, { endpoint: `http://127.0.0.1:${port}`, detectors: { agents: async () => [] } });
    const cfg = await loadConfig(root);
    expect(cfg.roles.implementer).toMatchObject({ endpoint: `http://127.0.0.1:${port}/v1`, model: "qwen3.8-27b" });
  });

  it("init: an --endpoint that doesn't answer is refused and writes nothing", async () => {
    const root = await repo();
    quiet();
    await expect(initCommand(root, { endpoint: "http://127.0.0.1:1", detectors: none })).rejects.toThrow(/no OpenAI-style model list at http:\/\/127\.0\.0\.1:1\/v1\/models/);
    await expect(readFile(join(root, ".pairloop", "config.yaml"))).rejects.toThrow();
  });

  it("init: --endpoint with a config already there says how to use it", async () => {
    const root = await repo();
    await mkdir(join(root, ".pairloop"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "version: 1\n");
    const log = quiet();
    await initCommand(root, { endpoint: "http://127.0.0.1:1", detectors: none });
    expect(log.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/config\.yaml exists, so --endpoint wasn't used/);
  });

  it("init: adds .pairloop/ to .gitignore, creating it when missing", async () => {
    const root = await repo();
    const log = quiet();
    await initCommand(root, { detectors: none });
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(".pairloop/\n");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("added .pairloop/ to .gitignore");
    expect(lines[lines.indexOf("added .pairloop/ to .gitignore") + 1]).toBe(`commit it when you're ready: git add .gitignore && git commit -m "Ignore .pairloop"`);
  });

  it("init: appends to an existing .gitignore without a final newline and never twice", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), "node_modules\ndist");
    quiet();
    await initCommand(root, { detectors: none });
    await initCommand(root, { detectors: none });
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("node_modules\ndist\n.pairloop/\n");
  });

  it("init: a .gitignore that already ignores .pairloop is left alone", async () => {
    for (const line of [".pairloop", "/.pairloop/", ".pairloop/"]) {
      const root = await repo();
      await writeFile(join(root, ".gitignore"), `${line}\n`);
      const log = quiet();
      await initCommand(root, { detectors: none });
      expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(`${line}\n`);
      expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes(".gitignore"))).toEqual([]);
    }
  });

  it("init: does not overwrite existing config", async () => {
    const root = await repo();
    await mkdir(join(root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "mine: true\n");
    await writeFile(join(root, ".pairloop", "rules", "shared.md"), "mine\n");
    const log = quiet();
    await initCommand(root, { detectors: none });
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).toBe("mine: true\n");
    expect(await readFile(join(root, ".pairloop", "rules", "shared.md"), "utf8")).toBe("mine\n");
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("kept .pairloop/config.yaml (exists)");
    expect(lines).toContain("kept .pairloop/rules/shared.md (exists)");
    expect(lines).toContain("wrote .pairloop/rules/planner.md");
  });

  it("init: writes excludes", async () => {
    const root = await repo();
    quiet();
    await initCommand(root, { detectors: none });
    const ex = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    expect(ex).toContain(".pairloop/runs/");
    expect(ex).toContain(".pairloop/lock");
  });

  it("init: refuses outside a repo and below the top level", async () => {
    const plain = await mkdtemp(join(tmpdir(), "pairloop-plain-"));
    cleanups.push(() => rm(plain, { recursive: true, force: true }));
    await expect(initCommand(plain, {})).rejects.toThrow(/not a git repository/);
    const root = await repo();
    await mkdir(join(root, "sub"));
    await expect(initCommand(join(root, "sub"), {})).rejects.toThrow(/top level/);
  });

  const ep = (models: string[]) => ({ url: "http://127.0.0.1:11434/v1", models });
  const cases: Array<[string, string[], Array<{ url: string; models: string[] }>, string | null]> = [
    ["endpoint via aider", ["claude-code", "aider"], [ep(["qwen"])], "go.mod"],
    ["endpoint alone", ["claude-code"], [ep(["qwen"])], "Cargo.toml"],
    ["endpoint with no models", [], [ep([])], "pytest.ini"],
    ["nothing detected, no test command", [], [], null],
    ["two agents", ["claude-code", "codex"], [], "go.mod"],
  ];
  for (const [name, agents, endpoints, marker] of cases) {
    it(`init: written file loads through loadConfig (${name})`, async () => {
      const root = await repo();
      if (marker) await writeFile(join(root, marker), "");
      quiet();
      await initCommand(root, { detectors: { agents: async () => agents, endpoints: async () => endpoints } });
      const cfg = await loadConfig(root);
      const text = await readFile(join(root, ".pairloop", "config.yaml"), "utf8");
      for (const role of ["planner", "implementer", "reviewer", "escalation"]) {
        expect(text).toMatch(new RegExp(`# [^\\n]+\\n\\s+${role}:`));
      }
      if (name === "endpoint via aider") expect(cfg.roles.implementer).toMatchObject({ agent: "aider", model: "openai/qwen" });
      if (name === "endpoint alone") expect(cfg.roles.implementer).toMatchObject({ endpoint: ep([]).url, model: "qwen" });
      if (name === "endpoint with no models") expect(text).toContain("set the real name");
      if (name === "nothing detected, no test command") {
        expect(text).toContain("nothing detected — install an agent CLI");
        expect(text).toContain("then run pairloop doctor");
        expect(cfg.roles.escalation).toBe("none");
      }
      if (name === "two agents") expect(cfg.roles.escalation).toMatchObject({ agent: "codex" });
      if (marker === null) {
        expect(cfg.tests.command).toBeNull();
        expect(text).toContain("no test setup found");
      } else {
        expect(text).toContain("detected from the project");
        expect(cfg.tests.command).toBe({ "go.mod": "go test ./...", "Cargo.toml": "cargo test", "pytest.ini": "pytest" }[marker]);
      }
    });
  }

  it("init: npm's placeholder test script counts as no test command", async () => {
    const root = await repo();
    await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
    quiet();
    await initCommand(root, { detectors: none });
    expect((await loadConfig(root)).tests.command).toBeNull();
  });

  it("init: the detected test command's prefix joins verify.allow when it is missing", async () => {
    const root = await repo();
    quiet();
    await initCommand(root, { detectors: { ...none, testCommand: async () => "just check --fast" } });
    const cfg = await loadConfig(root);
    expect(cfg.tests.command).toBe("just check --fast");
    expect(cfg.verify.allow).toEqual(["npm test", "npx vitest", "pytest", "go test", "cargo test", "just check --fast"]);
  });

  it("init: a prefix already allowed leaves verify.allow at its default", async () => {
    const root = await repo();
    quiet();
    await initCommand(root, { detectors: { ...none, testCommand: async () => "go test ./..." } });
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).not.toContain("verify");
  });
  it("init: test prefix keeps the script name", async () => {
    for (const cmd of ["npm run test:unit", "python -m pytest", "npm test"]) {
      const root = await repo();
      quiet();
      await initCommand(root, { detectors: { ...none, testCommand: async () => cmd } });
      expect((await loadConfig(root)).verify.allow).toContain(cmd);
    }
  });

});
