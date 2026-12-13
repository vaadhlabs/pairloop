import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Config } from "../../src/config/load.js";
import { baselineNote, checkRole, checkSpeed, doctorCommand, fromPlannerNote, roleNotes, sessionNote, singleCallNote } from "../../src/commands/doctor.js";
import { configSchema } from "../../src/config/schema.js";
import { EndpointAgent } from "../../src/agents/endpoint.js";
import { makeRepo } from "../helpers/repo.js";
import { writeConfig } from "./helpers.js";

let dir: string;
let repo: Awaited<ReturnType<typeof makeRepo>>;
beforeEach(async () => {
  repo = await makeRepo(); // before PATH is replaced: it needs git
  dir = await mkdtemp(join(tmpdir(), "pairloop-bin-"));
  vi.stubEnv("PATH", dir);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await repo.cleanup();
  await rm(dir, { recursive: true, force: true });
});

const SIGNED_IN = `{"loggedIn": true, "authMethod": "claude.ai"}`;
const SIGNED_OUT = `{"loggedIn": false, "authMethod": "none", "apiProvider": "firstParty"}`;
const fakeBin = async (name: string, authOut: string = name === "claude" ? SIGNED_IN : "") => {
  const f = join(dir, process.platform === "win32" ? `${name}.cmd` : name);
  await writeFile(f, `#!/bin/sh\necho '${authOut}'\n`);
  await chmod(f, 0o755);
  return f;
};
const cfg = (planner: Record<string, unknown>): Config =>
  ({ roles: { planner, implementer: planner, reviewer: planner, escalation: "none" }, agents: {}, limits: {}, prices: {} }) as unknown as Config;

describe("doctor", () => {
  it("doctor: missing bin reported and exit 1", async () => {
    const r = await checkRole(cfg({ agent: "aider" }), "planner");
    expect(r).toEqual({ ok: false, message: "aider not found on PATH" });

    await writeConfig(repo.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(1);
    expect(log.mock.calls.flat().join("\n")).toMatch(/claude-code not found on PATH/);
  });

  it("doctor: unverified preset warns", async () => {
    const bin = await fakeBin("aider");
    const r = await checkRole(cfg({ agent: "aider" }), "planner");
    expect(r.ok).toBe(true);
    expect(r.message).toBe(`aider found at ${bin} (flags not checked on this machine)`);
  });

  it("doctor: a verified preset says its flags were checked", async () => {
    const bin = await fakeBin("claude");
    expect(await checkRole(cfg({ agent: "claude-code" }), "planner")).toEqual({
      ok: true,
      message: `claude-code found at ${bin} (flags checked); signed in`,
    });
  });

  it("doctor: logged-out claude is reported with the login command", async () => {
    const bin = await fakeBin("claude", SIGNED_OUT);
    const r = await checkRole(cfg({ agent: "claude-code" }), "planner");
    expect(r).toEqual({ ok: false, message: "claude is not signed in; run: claude auth login", signIn: { argv: [bin, "auth", "login"], command: "claude auth login" } });
  });

  it("doctor: logged-in claude is ok", async () => {
    await fakeBin("claude", SIGNED_IN);
    expect((await checkRole(cfg({ agent: "claude-code" }), "planner")).ok).toBe(true);
  });

  it("doctor: a claude whose sign-in check errors or prints nothing warns, not FAIL", async () => {
    for (const body of ["echo 'unknown command auth' >&2\nexit 2", "exit 0"]) {
      const f = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
      await writeFile(f, `#!/bin/sh\n${body}\n`);
      await chmod(f, 0o755);
      const r = await checkRole(cfg({ agent: "claude-code" }), "planner");
      expect(r.ok).toBe(true);
      expect(r.warn).toBe(true);
      expect(r.message).toContain("could not check sign-in");
      expect(r.message).not.toContain("auth login");
    }
    await writeConfig(repo.root);
    await fakeBin("codex");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(0);
    expect(log.mock.calls.flat().join("\n")).toMatch(/^warn planner: claude-code found at \S+; could not check sign-in \(.+\)$/m);
  });

  it("doctor: says where personal rules come from and warns about skipped files; silent with none", async () => {
    await writeConfig(repo.root);
    await fakeBin("codex");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    expect(log.mock.calls.flat().join("\n")).not.toContain("rules:");
    log.mockClear();
    const rules = join(process.env.PAIRLOOP_CONFIG_DIR!, "rules");
    await mkdir(join(rules, "planner.md"), { recursive: true });
    await writeFile(join(rules, "shared.md"), "mine");
    try {
      await doctorCommand(repo.root);
      const out = log.mock.calls.flat().join("\n");
      expect(out).toContain(`ok   rules: personal rules from ${rules}`);
      expect(out).toContain(`warn rules: skipped ${join(rules, "planner.md")}: not a file`);
    } finally {
      await rm(rules, { recursive: true, force: true });
    }
  });

  it("doctor: empty cursor-agent status output warns", async () => {
    await fakeBin("cursor-agent", "");
    const r = await checkRole(cfg({ agent: "cursor-agent" }), "planner");
    expect(r.ok).toBe(true);
    expect(r.warn).toBe(true);
    expect(r.message).toContain("could not check sign-in");
  });

  it("doctor: signed-out cursor-agent is reported with the login command", async () => {
    const bin = await fakeBin("cursor-agent", "Not logged in");
    expect(await checkRole(cfg({ agent: "cursor-agent" }), "planner")).toEqual({
      ok: false,
      message: "cursor-agent is not signed in; run: cursor-agent login",
      signIn: { argv: [bin, "login"], command: "cursor-agent login" },
    });
    await fakeBin("cursor-agent", "Logged in as someone");
    expect((await checkRole(cfg({ agent: "cursor-agent" }), "planner")).ok).toBe(true);
  });

  it("doctor: a missing key variable and a silent endpoint are reported", async () => {
    vi.stubEnv("PAIRLOOP_TEST_KEY", "");
    const r = await checkRole(
      cfg({ endpoint: "http://127.0.0.1:1/v1", model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }),
      "planner",
    );
    expect(r.ok).toBe(false);
    expect(r.message).toContain("no answer from http://127.0.0.1:1/v1");
    expect(r.message).toContain("PAIRLOOP_TEST_KEY is not set");
  });

  it("doctor: an escalation role set to none is fine", async () => {
    expect(await checkRole(cfg({ agent: "aider" }), "escalation")).toEqual({ ok: true, message: "not used" });
  });

  it("doctor: prints the rules budget warning", async () => {
    await fakeBin("claude");
    await fakeBin("codex");
    await writeConfig(repo.root, "rules: { max_tokens: 1 }");
    await mkdir(join(repo.root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(repo.root, ".pairloop", "rules", "shared.md"), "x".repeat(100));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(0);
    expect(log.mock.calls.flat().join("\n")).toMatch(/over the 1 limit/);
  });

  it("doctor: agy warns that a role's model is ignored", async () => {
    await fakeBin("claude");
    await fakeBin("agy");
    await mkdir(join(repo.root, ".pairloop"), { recursive: true });
    await writeFile(
      join(repo.root, ".pairloop", "config.yaml"),
      [
        "version: 1",
        "roles:",
        "  planner: { agent: claude-code }",
        "  implementer: { agent: agy, model: gemini-x }",
        "  reviewer: { agent: claude-code }",
        "  escalation: none",
        "tests: { command: null }",
        "",
      ].join("\n"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(0);
    expect(log.mock.calls.flat()).toContain("warn implementer: agy has no model option; the model setting is ignored");
  });

  it("doctor: agy on an edit role warns about approval, and only on edit roles", () => {
    const agy = (role: Record<string, unknown>) => cfg(role);
    expect(roleNotes(agy({ agent: "agy" }), "implementer")).toEqual([
      "agy may refuse edits it can't get approved; check its approval setting (add the flag under extra_args)",
    ]);
    expect(roleNotes(agy({ agent: "agy" }), "planner")).toEqual([]);
    expect(roleNotes(agy({ agent: "codex", model: "m" }), "implementer")).toEqual([]);
    expect(roleNotes(agy({ agent: "agy", model: "m" }), "reviewer")).toEqual([
      "agy has no model option; the model setting is ignored",
    ]);
  });

  it("doctor: under a cap, warns about a cash role whose calls can't be priced", () => {
    const capped = (planner: Record<string, unknown>) => ({ ...cfg(planner), limits: { day_usd: 10 } }) as Config;
    expect(roleNotes(capped({ agent: "cursor-agent", auth: "api_key", api_key_env: "K", model: "mystery-model" }), "planner")).toContain(
      "planner (mystery-model) can't be priced, so its calls don't count toward limits; add it under prices:",
    );
    expect(roleNotes(cfg({ agent: "cursor-agent", auth: "api_key", api_key_env: "K", model: "mystery-model" }), "planner").join("\n")).not.toContain("can't be priced");
    expect(roleNotes(capped({ agent: "claude-code", auth: "api_key", api_key_env: "K" }), "planner").join("\n")).not.toContain("can't be priced");
  });

  it("doctor: warns when a login claude role would pick up ANTHROPIC_API_KEY", () => {
    const warning = "ANTHROPIC_API_KEY is set, so claude may bill that key instead of your login; set auth: api_key to count it as cash, or unset it";
    vi.stubEnv("ANTHROPIC_API_KEY", "sk-test");
    expect(roleNotes(cfg({ agent: "claude-code", auth: "login" }), "planner")).toContain(warning);
    expect(roleNotes(cfg({ agent: "claude-code", auth: "api_key", api_key_env: "ANTHROPIC_API_KEY" }), "planner")).not.toContain(warning);
    expect(roleNotes(cfg({ agent: "codex", auth: "login" }), "planner")).not.toContain(warning);
    vi.stubEnv("ANTHROPIC_API_KEY", "");
    expect(roleNotes(cfg({ agent: "claude-code", auth: "login" }), "planner")).not.toContain(warning);
  });

  it("doctor: prints a warning for each unknown config key", async () => {
    await fakeBin("claude");
    await fakeBin("codex");
    await writeConfig(repo.root, "colour: blue");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(0);
    expect(log.mock.calls.flat()).toContain("warn config: .pairloop/config.yaml: unknown key colour is ignored");
  });

  it("doctor: an endpoint's user and password are never printed", async () => {
    const r = await checkRole(cfg({ endpoint: "http://alice:s3cret@127.0.0.1:1/v1", model: "m" }), "planner");
    expect(r.ok).toBe(false);
    expect(r.message).toBe("no answer from http://***@127.0.0.1:1/v1");
  });

  it("doctor: a raw @ in the password is hidden whole", async () => {
    const r = await checkRole(cfg({ endpoint: "http://alice:p@ss-word@127.0.0.1:1/v1", model: "m" }), "planner");
    expect(r.message).toBe("no answer from http://***@127.0.0.1:1/v1");
  });

  it("doctor: the endpoint probe sends the same auth headers a run sends, and a refusal of them fails", async () => {
    const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
    let status = 200;
    const server = createServer((req, res) => {
      seen.push({ url: req.url ?? "", headers: req.headers });
      req.resume();
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [], choices: [{ message: { content: "ok" } }], content: [{ type: "text", text: "ok" }] }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    vi.stubEnv("PAIRLOOP_TEST_KEY", "sk-test");
    const auth = (h: IncomingHttpHeaders) => ({ authorization: h.authorization, "x-api-key": h["x-api-key"], "anthropic-version": h["anthropic-version"] });
    const promptDir = await mkdtemp(join(tmpdir(), "pairloop-doc-"));
    await writeFile(join(promptDir, "p.md"), "P");
    try {
      for (const api of ["openai", "anthropic"] as const) {
        const rc = { endpoint: `http://alice:s3cret@127.0.0.1:${port}/v1`, model: "m", api_key_env: "PAIRLOOP_TEST_KEY", api };
        seen.length = 0;
        status = 200;
        expect((await checkRole(cfg(rc), "planner")).ok, api).toBe(true);
        await new EndpointAgent(rc).run({ role: "reviewer", mode: "read_only", cwd: promptDir, runDir: promptDir, promptFile: join(promptDir, "p.md"), timeoutMs: 5000 });
        expect(seen.map((x) => x.url)).toEqual(["/v1/models", api === "openai" ? "/v1/chat/completions" : "/v1/messages"]);
        expect(auth(seen[0]!.headers), api).toEqual(auth(seen[1]!.headers));
        status = 401;
        const refused = await checkRole(cfg(rc), "planner");
        expect(refused.ok, api).toBe(false);
        expect(refused.message).toContain(`http://***@127.0.0.1:${port}/v1 refused the credentials (HTTP 401)`);
      }
    } finally {
      await new Promise((r) => server.close(r));
      await rm(promptDir, { recursive: true, force: true });
    }
  });

  it("doctor: 403 from /models is a warning, 401 with credentials is a failure", async () => {
    let status = 403;
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    vi.stubEnv("PAIRLOOP_TEST_KEY", "sk-test");
    try {
      const rc = { endpoint: `http://127.0.0.1:${port}/v1`, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" };
      const warn = await checkRole(cfg(rc), "planner");
      expect(warn.ok).toBe(true);
      expect(warn.warn).toBe(true);
      expect(warn.message).toContain("the key may lack permission to list models");
      status = 401;
      const bad = await checkRole(cfg(rc), "planner");
      expect(bad.ok).toBe(false);
      expect(bad.message).toContain("refused the credentials (HTTP 401)");
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("doctor: an endpoint with both a key and a user:pass@ address warns that api openai sends only the key", () => {
    const both = cfg({ endpoint: "http://alice:s3cret@127.0.0.1:1/v1", model: "m", api_key_env: "K" });
    expect(roleNotes(both, "planner")).toEqual([
      "the key in K replaces the Basic auth from the endpoint address (api: openai sends one authorization header); use api_key_env or the address, not both",
    ]);
    expect(roleNotes(cfg({ endpoint: "http://alice:s3cret@127.0.0.1:1/v1", model: "m", api_key_env: "K", api: "anthropic" }), "planner")).toEqual([]);
    expect(roleNotes(cfg({ endpoint: "http://127.0.0.1:1/v1", model: "m", api_key_env: "K" }), "planner")).toEqual([]);
  });

  it("doctor: an agent given a user:pass@ endpoint is warned that Basic auth applies only to endpoint roles", () => {
    const note = "Basic auth from the endpoint address only applies when pairloop calls the endpoint itself; aider gets the address without the user name and password";
    expect(roleNotes(cfg({ agent: "aider", endpoint: "http://alice:s3cret@127.0.0.1:1/v1" }), "implementer")).toEqual([note]);
    expect(roleNotes(cfg({ agent: "aider", endpoint: "http://127.0.0.1:1/v1" }), "implementer")).toEqual([]);
    const tpl = { ...cfg({ agent: "mine", endpoint: "http://alice:s3cret@127.0.0.1:1/v1" }), agents: { mine: { read_only: ["mine"], edit: ["mine", "{endpoint}"] } } } as unknown as Config;
    expect(roleNotes(tpl, "implementer")).toEqual([note.replace("aider", "mine")]);
  });

  it("doctor: says when review.mode single_call can't take effect", () => {
    const parse = (reviewer: string, mode: string) =>
      configSchema.parse({ version: 1, review: { mode }, roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: reviewer } } });
    expect(singleCallNote(parse("claude-code", "single_call"))).toBeNull();
    expect(singleCallNote(parse("codex", "agent"))).toBeNull();
    expect(singleCallNote(parse("codex", "single_call"))).toBe("roles.reviewer: codex can't run without tools, so review.mode single_call behaves as agent");
  });

  it("doctor: says why review.from_planner has no effect", async () => {
    const claude = { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } };
    const parse = (extra: Record<string, unknown>) => configSchema.parse({ version: 1, roles: claude, ...extra });
    expect(fromPlannerNote(parse({ sessions: "chain" }))).toBeNull();
    expect(fromPlannerNote(parse({ sessions: "chain", review: { from_planner: true } }))).toBeNull();
    expect(fromPlannerNote(parse({ roles: { ...claude, planner: { agent: "claude-code", session: "chain" } }, review: { from_planner: true } }))).toBeNull();
    expect(fromPlannerNote(parse({ review: { from_planner: true } }))).toBe(
      "review.from_planner has no effect: the planner starts a new session every call, so there is no session to fork; set sessions: chain or roles.planner.session: chain",
    );
    const cursor = configSchema.parse({ version: 1, sessions: "chain", roles: { ...claude, reviewer: { agent: "cursor-agent" } }, review: { from_planner: true } });
    expect(fromPlannerNote(cursor)).toBe("review.from_planner has no effect: only claude-code can fork a session, and it needs claude-code as both the planner and the reviewer");
    // a template of the user's own under the preset's name can't fork either
    const tpl = parse({ sessions: "chain", review: { from_planner: true }, agents: { "claude-code": { read_only: ["x"], edit: ["x"] } } });
    expect(fromPlannerNote(tpl)).toMatch(/^review\.from_planner has no effect: only claude-code can fork/);

    await mkdir(join(repo.root, ".pairloop"), { recursive: true });
    await writeFile(
      join(repo.root, ".pairloop", "config.yaml"),
      ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: claude-code }", "  reviewer: { agent: claude-code }", "review: { from_planner: true }", "tests: { command: null }", ""].join("\n"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    expect(log.mock.calls.flat()).toContain(
      "warn review.from_planner has no effect: the planner starts a new session every call, so there is no session to fork; set sessions: chain or roles.planner.session: chain",
    );
  });

  it("doctor: under sessions: chain, names each role whose agent starts a new session every call", async () => {
    const roles = {
      planner: { agent: "claude-code" },
      implementer: { agent: "codex" },
      reviewer: { endpoint: "http://127.0.0.1:1/v1", model: "q" },
    };
    const chained = configSchema.parse({ version: 1, roles, sessions: "chain" });
    expect(sessionNote(chained, "planner")).toBeNull();
    expect(sessionNote(chained, "implementer")).toBe("roles.implementer: codex starts a new session every call; sessions: chain has no effect for it");
    expect(sessionNote(chained, "reviewer")).toBe("roles.reviewer: endpoint starts a new session every call; sessions: chain has no effect for it");
    // fresh says nothing; one role's own session: chain is checked on its own
    expect(sessionNote(configSchema.parse({ version: 1, roles }), "reviewer")).toBeNull();
    const one = configSchema.parse({ version: 1, roles: { ...roles, implementer: { agent: "codex", session: "chain" } } });
    expect(sessionNote(one, "implementer")).toMatch(/^roles\.implementer: codex starts a new session every call/);
    expect(sessionNote(one, "reviewer")).toBeNull();
    // a template of the user's own has no sessions, even under a preset's name
    const tpl = configSchema.parse({ version: 1, sessions: "chain", roles: { ...roles, planner: { agent: "claude-code" } }, agents: { "claude-code": { read_only: ["x"], edit: ["x"] } } });
    expect(sessionNote(tpl, "planner")).toBe("roles.planner: claude-code starts a new session every call; sessions: chain has no effect for it");

    await mkdir(join(repo.root, ".pairloop"), { recursive: true });
    await writeFile(
      join(repo.root, ".pairloop", "config.yaml"),
      ["version: 1", "sessions: chain", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: claude-code }", '  reviewer: { endpoint: "http://127.0.0.1:1/v1", model: q }', "tests: { command: null }", ""].join("\n"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    const lines = log.mock.calls.flat();
    expect(lines).toContain("warn roles.reviewer: endpoint starts a new session every call; sessions: chain has no effect for it");
    expect(lines.join("\n")).not.toMatch(/roles\.(planner|implementer): /);
  });

  it("doctor: helper on cursor-agent warns it will be ignored", async () => {
    const c = {
      roles: {
        planner: { agent: "claude-code" },
        implementer: { agent: "cursor-agent", helper: { endpoint: "http://127.0.0.1:1/v1", model: "q" } },
        reviewer: { agent: "claude-code" },
        escalation: "none",
      },
      agents: {},
      limits: {},
    } as unknown as Config;
    expect(roleNotes(c, "implementer")).toContain("cursor-agent can't use a helper yet; it will be ignored");
    const ok = { ...c, roles: { ...c.roles, implementer: { agent: "claude-code", helper: { endpoint: "http://127.0.0.1:1/v1", model: "q" } } } } as unknown as Config;
    expect(roleNotes(ok, "implementer").join("\n")).not.toMatch(/helper/);
  });

  it("doctor: a reviewer helper under single_call is unused, said so, and not probed", async () => {
    const mk = (mode: string) =>
      ({
        roles: {
          planner: { agent: "claude-code" },
          implementer: { agent: "claude-code" },
          reviewer: { agent: "claude-code", helper: { endpoint: "http://127.0.0.1:1/v1", model: "q" } },
          escalation: "none",
        },
        agents: {},
        limits: {},
        review: { mode },
      }) as unknown as Config;
    expect(roleNotes(mk("single_call"), "reviewer").join("\n")).toMatch(/single_call.*helper is unused/);
    expect(roleNotes(mk("agent"), "reviewer").join("\n")).not.toMatch(/helper/);
    const r = await checkRole(mk("single_call"), "reviewer");
    expect(r.message).not.toMatch(/helper/);
  });

  it("doctor: helper endpoint that doesn't answer fails", async () => {
    await fakeBin("claude");
    const c = cfg({ agent: "claude-code" });
    (c.roles as unknown as Record<string, unknown>).implementer = {
      agent: "claude-code",
      helper: { endpoint: "http://127.0.0.1:1/v1", model: "q" },
    };
    const r = await checkRole(c, "implementer");
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/no answer from helper http:\/\/127\.0\.0\.1:1\/v1/);
  });

  it("doctor: helper endpoint that answers passes", async () => {
    await fakeBin("claude");
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    try {
      const c = cfg({ agent: "claude-code" });
      (c.roles as unknown as Record<string, unknown>).implementer = {
        agent: "claude-code",
        helper: { endpoint: `http://127.0.0.1:${port}/v1`, model: "q" },
      };
      const r = await checkRole(c, "implementer");
      expect(r).toMatchObject({ ok: true });
      expect(r.message).toContain(`helper http://127.0.0.1:${port}/v1 answers`);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it("doctor: an ignored helper is not probed, so a dead endpoint only warns", async () => {
    await fakeBin("cursor-agent", "Logged in as someone");
    const c = cfg({ agent: "cursor-agent" });
    (c.roles as unknown as Record<string, unknown>).implementer = {
      agent: "cursor-agent",
      helper: { endpoint: "http://127.0.0.1:1/v1", model: "q", api_key_env: "HELPER_NOT_SET" },
    };
    const r = await checkRole(c, "implementer");
    expect(r.ok).toBe(true);
    expect(r.message).not.toMatch(/helper|HELPER_NOT_SET/);
    expect(roleNotes(c, "implementer").join("\n")).toMatch(/can't use a helper yet/);
  });

  it("doctor: kept worktrees and a tests.command give one warn line pointing at the exclude", async () => {
    await writeConfig(repo.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await mkdir(join(repo.root, ".pairloop", "worktrees", "20261211-000000-aaaa"), { recursive: true });
    await mkdir(join(repo.root, ".pairloop", "worktrees", "20261211-000001-bbbb"), { recursive: true });
    await doctorCommand(repo.root);
    expect(log.mock.calls.flat().join("\n")).not.toContain("kept worktree"); // no tests.command, nothing to say
    const file = join(repo.root, ".pairloop", "config.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("tests: { command: null }", 'tests: { command: "npx vitest run" }'));
    log.mockClear();
    await doctorCommand(repo.root);
    const lines = log.mock.calls.flat().filter((l) => String(l).includes("kept worktree"));
    expect(lines).toEqual(["warn tests: 2 kept worktrees under .pairloop/worktrees; if your test runner scans dot-folders, exclude .pairloop (docs/worktrees.md)"]);
  });

  it("doctor: with a tests.command it says the tests run once before any change, or that tests.baseline turned that off", async () => {
    await writeConfig(repo.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const said = () => log.mock.calls.flat().map(String).filter((l) => l.includes("tests: ") && !l.includes("kept worktree"));
    await doctorCommand(repo.root);
    expect(said()).toEqual([]); // no tests.command, nothing to say
    const file = join(repo.root, ".pairloop", "config.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("tests: { command: null }", 'tests: { command: "npm test" }'));
    log.mockClear();
    await doctorCommand(repo.root);
    expect(said()).toEqual([`ok   tests: ${baselineNote(true)}`]);
    expect(baselineNote(true)).toMatch(/once before any change and stops if it can't run.*--allow-failing-tests.*tests\.baseline: false/);
    await writeFile(file, (await readFile(file, "utf8")).replace('tests: { command: "npm test" }', 'tests: { command: "npm test", baseline: false }'));
    log.mockClear();
    await doctorCommand(repo.root);
    expect(said()).toEqual([`ok   tests: ${baselineNote(false)}`]);
  });

  it("doctor: a model that isn't in the tool's list warns and points at pairloop models; one that is, a built-in list or a list that failed, doesn't", async () => {
    vi.stubEnv("XDG_CACHE_HOME", dir); // a cache of this test's own
    await fakeBin("claude");
    await fakeBin("codex");
    const cursor = join(dir, "cursor-agent");
    await writeFile(cursor, `#!/bin/sh\ncase "$1" in\n  --list-models) printf 'Available models\\n\\nauto - Auto (default)\\ngpt-5.3-codex - Codex 5.3\\n' ;;\n  *) echo 'Logged in as someone' ;;\nesac\n`);
    await chmod(cursor, 0o755);
    await writeConfig(repo.root);
    const file = join(repo.root, ".pairloop", "config.yaml");
    await writeFile(
      file,
      (await readFile(file, "utf8"))
        .replace("planner: { agent: claude-code }", "planner: { agent: claude-code, model: opux }")
        .replace("reviewer: { agent: claude-code }", "reviewer: { agent: cursor-agent, model: gpt-5.3-codex }")
        .replace("implementer: { agent: codex }", "implementer: { agent: codex, model: gpt-5-codex }")
        .replace("escalation: none", "escalation: { agent: cursor-agent, model: composer-9 }"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    const warned = log.mock.calls.flat().map(String).filter((l) => l.includes(".model "));
    // claude-code's list is built in (opus, sonnet, haiku) and it takes full model ids too, so "opux" isn't flagged
    expect(warned).toEqual([
      `warn escalation: roles.escalation.model "composer-9" isn't one of cursor-agent's models; see pairloop models escalation`,
    ]);
  });

  it("doctor: a .gitignore that ignores all of .pairloop gets one note; one that doesn't, none", async () => {
    vi.unstubAllEnvs(); // git is needed here
    await writeConfig(repo.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    expect(log.mock.calls.flat().filter((l) => String(l).includes(".gitignore"))).toEqual([]);
    await writeFile(join(repo.root, ".gitignore"), "node_modules\n.pairloop/\n");
    log.mockClear();
    await doctorCommand(repo.root);
    expect(log.mock.calls.flat().filter((l) => String(l).includes(".gitignore"))).toEqual([
      "warn git: your .gitignore ignores all of .pairloop/, so config and rules aren't shared; remove that line to share them",
    ]);
  });

  it("doctor: .git/info/exclude hiding all of .pairloop gets its own note; pairloop's run-state lines there don't", async () => {
    vi.unstubAllEnvs(); // git is needed here
    await writeConfig(repo.root);
    const exclude = join(repo.root, ".git", "info", "exclude");
    await mkdir(join(exclude, ".."), { recursive: true });
    await writeFile(exclude, ".pairloop/runs/\n.pairloop/lock\n.pairloop/locks/\n.pairloop/worktrees/\n");
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const notes = () => log.mock.calls.flat().map(String).filter((l) => l.startsWith("warn git:"));
    await doctorCommand(repo.root);
    expect(notes()).toEqual([]);
    await writeFile(exclude, ".pairloop\n", { flag: "a" });
    log.mockClear();
    await doctorCommand(repo.root);
    expect(notes()).toEqual(["warn git: your .git/info/exclude ignores all of .pairloop/, so config and rules can't be committed; remove that line to share them"]);
  });

  it("doctor: a config that doesn't set worktree.default gets one note about in-place runs; one that sets it, none", async () => {
    await writeConfig(repo.root);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    const note = "warn worktree: in-place runs: set worktree.default: true to work in a worktree and keep your own files free";
    expect(log.mock.calls.flat().filter((l) => String(l).includes("in-place"))).toEqual([note]);
    for (const v of ["true", "false"]) {
      await writeConfig(repo.root, `worktree: { default: ${v} }`);
      log.mockClear();
      await doctorCommand(repo.root);
      expect(log.mock.calls.flat().filter((l) => String(l).includes("in-place"))).toEqual([]);
    }
  });
});

/** An OpenAI-style server that streams `tokens` one-token chunks, `gapMs` apart, then the server's own count. */
async function streamingStub(tokens: number, gapMs: number) {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", async () => {
      if (req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "m" }] }));
        return;
      }
      bodies.push(JSON.parse(text));
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (let i = 0; i < tokens; i++) {
        if (i) await new Promise((r) => setTimeout(r, gapMs));
        res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `${i + 1} ` } }] })}\n\n`);
      }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }], usage: { completion_tokens: tokens } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { bodies, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, close: () => new Promise((r) => server.close(r)) };
}

describe("doctor speed", () => {
  it("doctor speed: a local endpoint is timed with one short answer and reported as tokens per second and minutes per small edit", async () => {
    const s = await streamingStub(21, 50); // 20 tokens after the first, over a second: about 20 a second
    try {
      const r = await checkSpeed({ endpoint: s.base, model: "m" });
      expect(r).not.toBeNull();
      expect(r!.warn).toBe(false);
      expect(r!.message).toMatch(/^writes about (1[7-9]|2[0-1]) tokens\/s; a small edit takes about 1 min$/);
      expect(s.bodies[0]).toMatchObject({ model: "m", stream: true, max_tokens: 64 });
      expect(JSON.stringify(s.bodies[0].messages).length).toBeLessThan(300);
    } finally {
      await s.close();
    }
  });

  it("doctor speed: under 5 tokens/s says it is slow and what is faster", async () => {
    const s = await streamingStub(9, 250); // 8 tokens over 2 s: 4 a second
    try {
      const r = await checkSpeed({ endpoint: s.base, model: "m" });
      expect(r!.warn).toBe(true);
      expect(r!.message).toMatch(/^writes about [34] tokens\/s; a small edit takes about [5-8] min; slow for everyday edits; a hosted model or claude-code as implementer will be faster$/);
    } finally {
      await s.close();
    }
  });

  it("doctor speed: a hosted endpoint is timed only with --speed, and a failure is a warning", async () => {
    expect(await checkSpeed({ endpoint: "http://pairloop-speed-test.invalid/v1", model: "m" })).toBeNull();
    const r = await checkSpeed({ endpoint: "http://pairloop-speed-test.invalid/v1", model: "m" }, { all: true });
    expect(r).toEqual({ warn: true, message: expect.stringMatching(/^couldn't time it: no answer from http:\/\/pairloop-speed-test\.invalid\/v1/) });
  });

  it("doctor speed: doctor times each endpoint on this machine once, on one line naming the roles that use it", async () => {
    const s = await streamingStub(5, 10);
    try {
      await writeConfig(repo.root);
      const file = join(repo.root, ".pairloop", "config.yaml");
      await writeFile(
        file,
        (await readFile(file, "utf8"))
          .replace("implementer: { agent: codex }", `implementer: { endpoint: "${s.base}", model: m }`)
          .replace("reviewer: { agent: claude-code }", `reviewer: { endpoint: "${s.base}", model: m }`),
      );
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      await doctorCommand(repo.root);
      const lines = log.mock.calls.flat().map(String).filter((l) => l.includes(" speed "));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^(ok  |warn) speed implementer, reviewer: writes about \d+ tokens\/s/);
      expect(s.bodies).toHaveLength(1);
    } finally {
      await s.close();
    }
  });

  it("doctor says how each role is paid", async () => {
    await writeConfig(repo.root);
    const file = join(repo.root, ".pairloop", "config.yaml");
    await writeFile(
      file,
      (await readFile(file, "utf8"))
        .replace("planner: { agent: claude-code }", "planner: { agent: claude-code }")
        .replace("implementer: { agent: codex }", "implementer: { endpoint: 'http://127.0.0.1:9/v1', model: m }")
        .replace("reviewer: { agent: claude-code }", "reviewer: { agent: claude-code, auth: api_key, api_key_env: ANTHROPIC_KEY_TEAM }")
        .replace("escalation: none", "escalation: { endpoint: 'https://api.example.com/v1', model: m }"),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await doctorCommand(repo.root);
    const lines = log.mock.calls.flat().map(String).filter((l) => l.includes(" pay "));
    expect(lines.map((l) => l.replace(/^ok\s+pay /, ""))).toEqual([
      "planner: your claude-code login (a seat)",
      "implementer: endpoint on this machine (free)",
      "reviewer: API key in ANTHROPIC_KEY_TEAM (cash)",
      "escalation: endpoint api.example.com (cash)",
    ]);
  });

  it("doctor checks every escalation entry and labels each when there are several", async () => {
    const claude = await fakeBin("claude");
    await writeConfig(repo.root);
    const file = join(repo.root, ".pairloop", "config.yaml");
    await writeFile(file, (await readFile(file, "utf8")).replace("escalation: none", "escalation: [{ agent: claude-code }, { agent: aider }]"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await doctorCommand(repo.root)).toBe(1);
    const lines = log.mock.calls.flat().map(String);
    expect(lines).toContain(`ok   escalation[1]: claude-code found at ${claude} (flags checked); signed in`);
    expect(lines).toContain("FAIL escalation[2]: aider not found on PATH");
    expect(lines).toContain("ok   pay escalation[1]: your claude-code login (a seat)");
    expect(lines).toContain("ok   pay escalation[2]: your aider login (a seat)");
    expect(lines.some((l) => / escalation: /.test(l))).toBe(false);
  });
});
