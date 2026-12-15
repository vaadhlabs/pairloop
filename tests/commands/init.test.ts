import { describe, it, expect, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, readFile, writeFile, rm, symlink, rename } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { join } from "node:path";
import { ALL_IGNORED_NOTE, EXCLUDED_NOTE, initCommand, initWorkspaceCommand, STATE_IGNORE } from "../../src/commands/init.js";
import { existsSync } from "node:fs";
import { execa } from "execa";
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

  it("init: ignores only run state, in .pairloop/.gitignore, so config and rules show up to commit", async () => {
    const root = await repo();
    const log = quiet();
    await initCommand(root, { detectors: none });
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    expect(await readFile(join(root, ".pairloop", ".gitignore"), "utf8")).toBe(STATE_IGNORE);
    // run state as a run leaves it, in a single-repo project and in a workspace's state folder
    for (const f of ["runs/r1/status.json", "lock", "locks/x.lock", "worktrees/r1/a.txt", "bench/b.json", "queue/q.json", "ws-w/runs/r/s.json", "ws-w/locks/l", "ws-w/worktrees/r/a", "ws-w/queue/q.json"]) {
      await mkdir(join(root, ".pairloop", f, ".."), { recursive: true });
      await writeFile(join(root, ".pairloop", f), "x");
    }
    const st = (await execa("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: root })).stdout.split("\n").map((l) => l.slice(3)).sort();
    expect(st).toEqual([".pairloop/.gitignore", ".pairloop/config.yaml", ...RULE_NAMES.map((n) => `.pairloop/rules/${n}.md`)].sort());
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines).toContain("wrote .pairloop/.gitignore");
    expect(lines).toContain("commit .pairloop/ (config.yaml, rules/ and .gitignore) so your team gets the same setup");
    expect(lines.filter((l) => l.includes("ignores all of"))).toEqual([]);
    expect(lines.at(-1)).toBe('Next: pairloop doctor checks each tool; then pairloop "what you want built". From Cursor or Claude Code: pairloop install cursor (or claude).');
  });

  it("init: never touches the project's own .gitignore", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), "node_modules\ndist");
    quiet();
    await initCommand(root, { detectors: none });
    await initCommand(root, { detectors: none });
    expect(await readFile(join(root, ".gitignore"), "utf8")).toBe("node_modules\ndist");
  });

  it("init: a .gitignore that ignores all of .pairloop is left alone, with one note saying config and rules aren't shared", async () => {
    for (const line of [".pairloop", "/.pairloop/", ".pairloop/"]) {
      const root = await repo();
      await writeFile(join(root, ".gitignore"), `${line}\n`);
      const log = quiet();
      log.mockClear();
      await initCommand(root, { detectors: none });
      expect(await readFile(join(root, ".gitignore"), "utf8")).toBe(`${line}\n`);
      const lines = log.mock.calls.map((c) => String(c[0]));
      expect(lines.filter((l) => l.includes(".gitignore") && !l.startsWith("wrote"))).toEqual([ALL_IGNORED_NOTE]);
      expect(lines.filter((l) => l.startsWith("commit "))).toEqual([]);
    }
  });

  it("init: .git/info/exclude hiding all of .pairloop gets its own note instead of the commit line", async () => {
    const root = await repo();
    await mkdir(join(root, ".git", "info"), { recursive: true });
    await writeFile(join(root, ".git", "info", "exclude"), "/.pairloop/\n");
    const log = quiet();
    await initCommand(root, { detectors: none });
    const lines = log.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes("ignores all of"))).toEqual([EXCLUDED_NOTE]);
    expect(lines.filter((l) => l.startsWith("commit "))).toEqual([]);
  });

  it("init: a new config runs in a worktree, links the ignored dependency folders it finds, and suggests setup in a comment", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), "node_modules/\n.venv\nvendor/\n");
    for (const d of ["node_modules", ".venv", "venv"]) await mkdir(join(root, d));
    await writeFile(join(root, "package-lock.json"), "{}");
    await writeFile(join(root, "requirements.txt"), "");
    quiet();
    await initCommand(root, { detectors: none });
    const cfg = await loadConfig(root);
    // venv is there but not ignored, vendor is ignored but not there: neither is linked
    expect(cfg.worktree).toMatchObject({ default: true, link: ["node_modules", ".venv"], setup: null });
    const text = await readFile(join(root, ".pairloop", "config.yaml"), "utf8");
    expect(text).toMatch(/^\s*# setup: npm ci$/m);
    expect(text).not.toMatch(/pip install/);
  });

  it("init: with no dependency folders or lockfile, a worktree run by default and nothing to link or set up", async () => {
    const root = await repo();
    quiet();
    await initCommand(root, { detectors: none });
    expect((await loadConfig(root)).worktree).toMatchObject({ default: true, link: [], setup: null });
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).not.toMatch(/setup:/);
  });

  it("init: suggests the setup command for the lockfile it finds", async () => {
    for (const [file, cmd] of [["pnpm-lock.yaml", "pnpm install --frozen-lockfile"], ["uv.lock", "uv sync"], ["requirements.txt", "pip install -r requirements.txt"]] as const) {
      const root = await repo();
      await writeFile(join(root, file), "");
      quiet();
      await initCommand(root, { detectors: none });
      expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8"), file).toContain(`# setup: ${cmd}`);
    }
  });

  /** Runs init in a fresh repo after `make` lays out the project; returns the loaded worktree section and the text. */
  async function initWith(make: (root: string) => Promise<void>, testCommand?: string) {
    const root = await repo();
    await make(root);
    quiet();
    await initCommand(root, { detectors: testCommand ? { ...none, testCommand: async () => testCommand } : none });
    return { root, cfg: await loadConfig(root), text: await readFile(join(root, ".pairloop", "config.yaml"), "utf8") };
  }

  it("init: an npm workspace's node_modules isn't linked; each worktree runs the install, and the comment says why", async () => {
    // the reviewer's case: node_modules/pkg is a link back to packages/pkg
    const { cfg, text } = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules/\n");
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "root", workspaces: ["packages/*"], scripts: { test: "node t.js" } }));
      await writeFile(join(root, "package-lock.json"), "{}");
      await mkdir(join(root, "packages", "pkg"), { recursive: true });
      await mkdir(join(root, "node_modules"));
      await symlink("../packages/pkg", join(root, "node_modules", "pkg"));
    });
    expect(cfg.worktree).toMatchObject({ default: true, link: [], setup: "npm ci" });
    expect(text).toMatch(/^\s*# node_modules isn't linked: this is a JS workspace, and its node_modules links back to the project's own packages, so a worktree's tests would run your original code$/m);
    expect(text).toMatch(/^\s*setup: npm ci$/m);
    expect(text).not.toMatch(/uncomment/);
  });

  it("init: a pnpm workspace gets the frozen pnpm install, and yarn.lock the frozen yarn one", async () => {
    const pnpm = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules\n");
      await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
      await writeFile(join(root, "pnpm-lock.yaml"), "");
      await mkdir(join(root, "node_modules"));
    });
    expect(pnpm.cfg.worktree).toMatchObject({ link: [], setup: "pnpm install --frozen-lockfile" });
    const yarn = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules\n");
      await writeFile(join(root, "package.json"), JSON.stringify({ workspaces: { packages: ["a"] } }));
      await writeFile(join(root, "yarn.lock"), "");
      await mkdir(join(root, "node_modules"));
    });
    expect(yarn.cfg.worktree).toMatchObject({ link: [], setup: "yarn install --frozen-lockfile" });
  });

  it("init: a plain project's node_modules is still linked, with setup only suggested", async () => {
    const { cfg, text } = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules/\n");
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "app", scripts: { test: "vitest" } }));
      await writeFile(join(root, "package-lock.json"), "{}");
      await mkdir(join(root, "node_modules", "left-pad"), { recursive: true });
    });
    expect(cfg.worktree).toMatchObject({ link: ["node_modules"], setup: null });
    expect(text).toMatch(/^\s*# setup: npm ci$/m);
  });

  it("init: a project whose parts each have their own node_modules links those too, but not ones in build output or ones that link back", async () => {
    const { cfg, text } = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules/\ncdk.out/\n");
      await writeFile(join(root, "package.json"), JSON.stringify({ name: "app" }));
      await mkdir(join(root, "shared"));
      for (const d of ["node_modules/jest", "parts/b/node_modules/moment", "parts/a/node_modules/moment", "parts/a/node_modules/moment/node_modules/x", "cdk.out/asset/node_modules/moment", "parts/c/node_modules"]) {
        await mkdir(join(root, d), { recursive: true });
      }
      await symlink("../../../shared", join(root, "parts", "c", "node_modules", "shared"));
    });
    expect(cfg.worktree).toMatchObject({ link: ["node_modules", "parts/a/node_modules", "parts/b/node_modules"], setup: null });
    expect(text).toMatch(/^\s*# not linked, because they link back to the project's own code: parts\/c\/node_modules$/m);
  });

  it("init: a JS workspace's nested node_modules aren't linked either", async () => {
    const { cfg } = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), "node_modules\n");
      await writeFile(join(root, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
      await mkdir(join(root, "node_modules"));
      await mkdir(join(root, "packages", "a", "node_modules", "x"), { recursive: true });
    });
    expect(cfg.worktree).toMatchObject({ link: [], setup: "pnpm install" });
  });

  it("init: a .venv with an editable install of the project isn't linked; a plain one is", async () => {
    const site = (root: string) => join(root, ".venv", "lib", "python3.12", "site-packages");
    const python = async (root: string, extra: (root: string) => Promise<void>) => {
      await writeFile(join(root, ".gitignore"), ".venv/\n");
      await writeFile(join(root, "pyproject.toml"), "[project]\nname = 'app'\n");
      await mkdir(site(root), { recursive: true });
      await mkdir(join(root, "src"));
      await extra(root);
    };
    // pip/hatchling: a .pth line naming the project's src folder; no uv.lock, so a venv of its own and pip
    const pth = await initWith((root) => python(root, (r) => writeFile(join(site(r), "_app.pth"), `${join(r, "src")}\n`)));
    expect(pth.cfg.worktree).toMatchObject({ link: [], setup: "python3 -m venv .venv && .venv/bin/pip install -e . pytest" });
    expect(pth.cfg.tests.command).toBe(".venv/bin/python -m pytest");
    expect(pth.text).toMatch(/^\s*# \.venv isn't linked: it holds an editable install of this project, so a worktree's tests would import your original code$/m);
    // uv: direct_url.json marked editable, with uv.lock there
    const uv = await initWith((root) =>
      python(root, async (r) => {
        await writeFile(join(r, "uv.lock"), "");
        await mkdir(join(site(r), "app-0.1.dist-info"));
        await writeFile(join(site(r), "app-0.1.dist-info", "direct_url.json"), JSON.stringify({ url: pathToFileURL(r).href, dir_info: { editable: true } }));
      }),
    );
    expect(uv.cfg.worktree).toMatchObject({ link: [], setup: "uv sync" });
    expect(uv.cfg.tests.command).toBe("uv run pytest");
    // a .pth into the venv itself, or a non-editable install, is not the project's code: linked as before
    const plain = await initWith((root) =>
      python(root, async (r) => {
        await writeFile(join(site(r), "distutils-precedence.pth"), "import os\n");
        await writeFile(join(site(r), "self.pth"), `${site(r)}/extra\n`);
        await mkdir(join(site(r), "requests-2.0.dist-info"));
        await writeFile(join(site(r), "requests-2.0.dist-info", "direct_url.json"), JSON.stringify({ url: "https://x/requests.whl", archive_info: {} }));
      }),
    );
    expect(plain.cfg.worktree).toMatchObject({ link: [".venv"], setup: null });
    expect(plain.cfg.tests.command).toBe("pytest");
  });

  it("init: with both .venv and venv editable, neither is linked and one environment is made", async () => {
    const { cfg, text } = await initWith(async (root) => {
      await writeFile(join(root, ".gitignore"), ".venv/\nvenv/\n");
      await writeFile(join(root, "pyproject.toml"), "[project]\nname = 'app'\n");
      await mkdir(join(root, "src"));
      for (const v of [".venv", "venv"]) {
        const site = join(root, v, "lib", "python3.12", "site-packages");
        await mkdir(site, { recursive: true });
        await writeFile(join(site, "_app.pth"), `${join(root, "src")}\n`);
      }
    });
    expect(cfg.worktree).toMatchObject({ link: [], setup: "python3 -m venv .venv && .venv/bin/pip install -e . pytest" });
    expect(text).toMatch(/^\s*# \.venv isn't linked: it holds an editable install/m);
    expect(text).toMatch(/^\s*# venv isn't linked: it holds an editable install/m);
  });

  it("init: the editable-venv rewrite covers pytest <args> and python -m pytest <args>, keeping the args", async () => {
    const editable = async (root: string) => {
      await writeFile(join(root, ".gitignore"), ".venv/\n");
      await writeFile(join(root, "pyproject.toml"), "[project]\nname = 'app'\n");
      const site = join(root, ".venv", "lib", "python3.12", "site-packages");
      await mkdir(site, { recursive: true });
      await mkdir(join(root, "src"));
      await writeFile(join(site, "_app.pth"), `${join(root, "src")}\n`);
    };
    const run = async (cmd: string) => (await initWith(editable, cmd)).cfg.tests.command;
    expect(await run("pytest -x tests/unit")).toBe(".venv/bin/python -m pytest -x tests/unit");
    expect(await run("python -m pytest -q")).toBe(".venv/bin/python -m pytest -q");
    expect(await run("python3 -m pytest tests -k a")).toBe(".venv/bin/python -m pytest tests -k a");
    expect(await run("pytest")).toBe(".venv/bin/python -m pytest");
    // not pytest at all, or only starting with the letters: left alone
    expect(await run("pytester -x")).toBe("pytester -x");
    expect(await run("tox")).toBe("tox");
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


  describe("profiles", () => {
    const profileFile = async (text: string) => {
      const dir = await mkdtemp(join(tmpdir(), "pairloop-init-profile-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const f = join(dir, "team.yaml");
      await writeFile(f, text);
      return { dir, f };
    };

    it("init: --profile writes the profile's roles and keeps the detected test command", async () => {
      const root = await repo();
      await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
      quiet();
      await initCommand(root, { detectors: none, profile: "api-keys" });
      const text = await readFile(join(root, ".pairloop", "config.yaml"), "utf8");
      expect(text.startsWith("# from profile api-keys")).toBe(true);
      const cfg = await loadConfig(root);
      expect(cfg.tests.command).toBe("npm test");
      expect(cfg.roles.implementer).toMatchObject({ agent: "claude-code", model: "sonnet", auth: "api_key", api_key_env: "ANTHROPIC_API_KEY" });
      expect(cfg.limits).toEqual({ run_usd: 5, day_usd: 50 });
      expect(cfg.unattended.require_api_key).toBe(true);
      expect(cfg.sessions).toBe("fresh");
      expect(existsSync(join(root, ".pairloop", ".gitignore"))).toBe(true);
      for (const n of RULE_NAMES) expect(existsSync(join(root, ".pairloop", "rules", `${n}.md`))).toBe(true);
    });

    it("init: --profile carries sessions, review and prices, and a file profile is named by its path", async () => {
      const root = await repo();
      const { f } = await profileFile(
        "version: 1\nroles:\n  planner: { agent: claude-code }\n  implementer: { agent: claude-code }\n  reviewer: { agent: claude-code }\nsessions: chain\nreview: { fresh_final: true }\nprices:\n  my-model: { input: 1, output: 2 }\nloop: { max_fix_rounds: 5 }\n",
      );
      quiet();
      await initCommand(root, { detectors: none, profile: f });
      const cfg = await loadConfig(root);
      expect(cfg.sessions).toBe("chain");
      expect(cfg.review.fresh_final).toBe(true);
      expect(cfg.prices["my-model"]).toMatchObject({ input: 1, output: 2 });
      // sections outside the list are not carried
      expect(cfg.loop.max_fix_rounds).toBe(2);
      expect((await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).split("\n")[0]).toBe(`# from profile ${f}`);
    });

    it("init: --profile fetches an https profile through the injected fetch", async () => {
      const root = await repo();
      const text = "version: 1\nroles:\n  planner: { agent: claude-code }\n  implementer: { agent: claude-code }\n  reviewer: { agent: claude-code }\n";
      quiet();
      await initCommand(root, { detectors: none, profile: "https://team.example/p.yaml", fetch: (async () => new Response(text)) as unknown as typeof fetch });
      expect((await loadConfig(root)).roles.planner.agent).toBe("claude-code");
    });

    it("init: a profile URL's token never reaches the committed config, and stray keys are left out", async () => {
      const root = await repo();
      const text = "version: 1\nroles:\n  planner: { agent: claude-code, api_key: sk-STRAY-123 }\n  implementer: { agent: claude-code }\n  reviewer: { agent: claude-code }\nlimits: { day_usd: 5, typo_usd: 1 }\n";
      quiet();
      await initCommand(root, { detectors: none, profile: "https://raw.team.example/p.yaml?token=SECRET123", fetch: (async () => new Response(text)) as unknown as typeof fetch });
      const written = await readFile(join(root, ".pairloop", "config.yaml"), "utf8");
      expect(written.split("\n")[0]).toBe("# from profile https://raw.team.example/p.yaml");
      expect(written).not.toMatch(/SECRET123|sk-STRAY|api_key:|typo_usd/);
      expect((await loadConfig(root)).limits).toEqual({ day_usd: 5 });
    });

    it("init: an invalid personal profile is refused and init writes nothing", async () => {
      const root = await repo();
      const { dir } = await profileFile("version: 1\nroles:\n  planner: { agent: nope }\n");
      await rename(join(dir, "team.yaml"), join(dir, "profile.yaml"));
      vi.stubEnv("PAIRLOOP_CONFIG_DIR", dir);
      quiet();
      try {
        await expect(initCommand(root, { detectors: none })).rejects.toThrow(/profile .*profile\.yaml isn't a valid config: roles\.implementer/);
      } finally {
        vi.unstubAllEnvs();
      }
      expect(existsSync(join(root, ".pairloop"))).toBe(false);
    });

    it("init --workspace: --profile writes the profile's roles into the workspace's config", async () => {
      const folder = await mkdtemp(join(tmpdir(), "pairloop-init-ws-"));
      cleanups.push(() => rm(folder, { recursive: true, force: true }));
      const ws = { folder, stem: "shop", stateDir: join(folder, ".pairloop", "ws-shop"), file: join(folder, "shop.code-workspace") };
      quiet();
      await initWorkspaceCommand(ws, { detectors: none, profile: "api-keys" });
      const text = await readFile(join(ws.stateDir, "config.yaml"), "utf8");
      expect(text.split("\n")[0]).toBe("# from profile api-keys");
      expect(text).toMatch(/implementer:.*agent: claude-code.*auth: api_key/s);
      expect(text).toMatch(/day_usd: 50/);
      // a workspace has no test command of its own
      expect(text).toMatch(/command: null/);
      expect(existsSync(join(folder, ".pairloop", "config.yaml"))).toBe(false);
    });

    it("init: an invalid profile is refused and init writes nothing", async () => {
      const root = await repo();
      const { f } = await profileFile("version: 1\nroles: {}\n");
      quiet();
      await expect(initCommand(root, { detectors: none, profile: f })).rejects.toThrow(/isn't a valid config/);
      expect(existsSync(join(root, ".pairloop"))).toBe(false);
    });

    it("init: --profile still never overwrites an existing config", async () => {
      const root = await repo();
      await mkdir(join(root, ".pairloop"), { recursive: true });
      await writeFile(join(root, ".pairloop", "config.yaml"), "version: 1\n# mine\n");
      const log = quiet();
      await initCommand(root, { detectors: none, profile: "claude-only" });
      expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).toBe("version: 1\n# mine\n");
      expect(log.mock.calls.map((c) => String(c[0]))).toContain("kept .pairloop/config.yaml (exists)");
    });

    it("init: uses the personal profile.yaml when there is no --profile", async () => {
      const root = await repo();
      const { dir } = await profileFile(
        "version: 1\nroles:\n  planner: { agent: claude-code, model: opus }\n  implementer: { agent: claude-code, model: haiku }\n  reviewer: { agent: claude-code }\n",
      );
      await rename(join(dir, "team.yaml"), join(dir, "profile.yaml"));
      vi.stubEnv("PAIRLOOP_CONFIG_DIR", dir);
      const log = quiet();
      await initCommand(root, { detectors: none });
      vi.unstubAllEnvs();
      expect(log.mock.calls.map((c) => String(c[0]))).toContain(`using your profile from ${join(dir, "profile.yaml")}`);
      expect((await loadConfig(root)).roles.implementer.model).toBe("haiku");
    });

    it("init: without a profile anywhere it writes the detected starter, as before", async () => {
      const root = await repo();
      const dir = await mkdtemp(join(tmpdir(), "pairloop-empty-config-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      vi.stubEnv("PAIRLOOP_CONFIG_DIR", dir);
      const log = quiet();
      await initCommand(root, { detectors: none });
      vi.unstubAllEnvs();
      expect(log.mock.calls.map((c) => String(c[0])).some((l) => l.startsWith("using your profile"))).toBe(false);
      expect((await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).startsWith("# from profile")).toBe(false);
    });
  });
});
