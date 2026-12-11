import { describe, expect, it, afterEach } from "vitest";
import { configSchema } from "../../src/config/schema.js";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo } from "../helpers/repo.js";
import { loadConfig, loadConfigWithWarnings, ConfigError, DEFAULTS } from "../../src/config/load.js";

const fixtures = join(fileURLToPath(new URL(".", import.meta.url)), "../fixtures/config");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function rootWith(fixture?: string): Promise<string> {
  const repo = await makeRepo();
  cleanups.push(repo.cleanup);
  if (fixture) {
    await mkdir(join(repo.root, ".pairloop"));
    await copyFile(join(fixtures, fixture), join(repo.root, ".pairloop/config.yaml"));
  }
  return repo.root;
}

async function failure(fixture: string): Promise<string> {
  const err = await loadConfig(await rootWith(fixture)).then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(ConfigError);
  return (err as ConfigError).message;
}

describe("config", () => {
  it("config: minimal file gets defaults", async () => {
    const cfg = await loadConfig(await rootWith("minimal.yaml"));
    expect(cfg.loop.max_fix_rounds).toBe(2);
    expect(cfg.tests.command).toBeNull();
    expect(cfg.tests.timeout_s).toBe(900);
    expect(cfg.roles.escalation).toBe("none");
    expect(cfg.roles.planner.timeout_s).toBe(1800);
    expect(cfg.verify.allow).toContain("pytest");
    expect(cfg.git.require_clean).toBe(true);
    expect(cfg.rules.max_tokens).toBe(1500);
    expect(cfg.agents).toEqual({});
  });

  it("config: defaults are not shared between loads", async () => {
    const first = await loadConfig(await rootWith("minimal.yaml"));
    first.verify.allow.push("rm");
    first.agents["x"] = { read_only: ["x"], edit: ["x"] };
    const second = await loadConfig(await rootWith("minimal.yaml"));
    expect(second.verify.allow).not.toContain("rm");
    expect(second.agents).toEqual({});
    expect(DEFAULTS.verify.allow).not.toContain("rm");
    expect(Object.isFrozen(DEFAULTS.verify.allow)).toBe(true);
  });

  it("config: role needs agent or endpoint", async () => {
    expect(await failure("no-agent.yaml")).toContain("roles.reviewer.agent: required when endpoint is missing");
  });

  it("config: endpoint without agent needs model", async () => {
    expect(await failure("endpoint-no-model.yaml")).toContain("roles.implementer.model");
  });

  it("config: max_fix_rounds 6 rejected", async () => {
    expect(await failure("rounds-6.yaml")).toContain("loop.max_fix_rounds");
  });

  it("config: escalation none accepted", async () => {
    const cfg = await loadConfig(await rootWith("escalation-none.yaml"));
    expect(cfg.roles.escalation).toBe("none");
  });

  it("config: aider as reviewer rejected", async () => {
    const msg = await failure("aider-reviewer.yaml");
    expect(msg).toContain("roles.reviewer.agent");
    expect(msg).toContain("aider can't run read-only");
    expect(msg).not.toContain("roles.implementer");
  });

  it("config: gemini as reviewer rejected", async () => {
    const msg = await failure("gemini-reviewer.yaml");
    expect(msg).toContain("roles.reviewer.agent");
    expect(msg).toContain("gemini can't run read-only");
  });

  it("config: unknown agent name not in presets or agents is rejected", async () => {
    const msg = await failure("unknown-agent.yaml");
    expect(msg).toContain("roles.reviewer.agent");
    expect(msg).toContain("nonesuch");
    expect(msg).toContain("claude-code");
    expect(msg).toContain("my-tool");
    expect(msg).not.toContain("roles.implementer");
  });

  it("config: missing file throws ConfigError mentioning pairloop init", async () => {
    const err = await loadConfig(await rootWith()).catch((e) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect(err.message).toContain("pairloop init");
  });

  it("config: unknown keys load with a warning each", async () => {
    const root = await rootWith("minimal.yaml");
    const text = "version: 1\nroles:\n  planner: { agent: claude-code, modle: x }\n  implementer: { agent: codex }\n  reviewer: { agent: claude-code }\nloop: { max_fix_round: 3 }\ncolour: blue\n";
    await writeFile(join(root, ".pairloop/config.yaml"), text);
    const { config, warnings } = await loadConfigWithWarnings(root);
    expect(config.loop.max_fix_rounds).toBe(2);
    expect(warnings).toEqual([
      ".pairloop/config.yaml: unknown key roles.planner.modle is ignored",
      ".pairloop/config.yaml: unknown key loop.max_fix_round is ignored",
      ".pairloop/config.yaml: unknown key colour is ignored",
    ]);
    expect((await loadConfigWithWarnings(await rootWith("minimal.yaml"))).warnings).toEqual([]);
  });
});

describe("config: helper", () => {
  const base = (over: Record<string, unknown>) => ({
    version: 1,
    roles: { planner: { agent: "claude-code" }, implementer: { agent: "claude-code" }, reviewer: { agent: "claude-code" }, ...over },
  });
  const helper = { endpoint: "http://localhost:11434/v1", model: "qwen" };

  it("config: helper on reviewer is rejected", () => {
    const r = configSchema.safeParse(base({ reviewer: { agent: "claude-code", helper } }));
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error!.issues)).toMatch(/only allowed on the implementer and escalation/);
  });

  it("config: helper on implementer and escalation is accepted; endpoint is required", () => {
    const ok = configSchema.safeParse(base({ implementer: { agent: "claude-code", helper }, escalation: { agent: "claude-code", helper } }));
    expect(ok.success).toBe(true);
    const bad = configSchema.safeParse(base({ implementer: { agent: "claude-code", helper: { agent: "aider", model: "x" } } }));
    expect(bad.success).toBe(false);
  });
});
