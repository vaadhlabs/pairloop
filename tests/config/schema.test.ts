import { describe, it, expect } from "vitest";
import { configIssues, configSchema } from "../../src/config/schema.js";

const roles = {
  planner: { agent: "claude-code" },
  implementer: { agent: "claude-code" },
  reviewer: { agent: "claude-code" },
};

describe("schema", () => {
  it("schema: worktree and parallel defaults; parallel.max 0 and 9 refused", () => {
    const a = configSchema.parse({ version: 1, roles });
    expect(a.worktree).toEqual({ default: false, setup: null, link: [], members: {} });
    expect(a.parallel).toEqual({ max: 2 });
    expect(configSchema.parse({ version: 1, roles }).worktree.link).not.toBe(a.worktree.link);
    for (const max of [0, 9]) expect(configSchema.safeParse({ version: 1, roles, parallel: { max } }).success).toBe(false);
    expect(configSchema.safeParse({ version: 1, roles, parallel: { max: 8 } }).success).toBe(true);
  });
});

describe("schema: auth and prices", () => {
  it("auth api_key without api_key_env is refused", () => {
    const r = configSchema.safeParse({ version: 1, roles: { ...roles, planner: { agent: "claude-code", auth: "api_key" } } });
    expect(r.success).toBe(false);
    expect(r.error!.issues.map((i) => i.message)).toContain("auth api_key needs api_key_env");
    expect(configSchema.safeParse({ version: 1, roles: { ...roles, planner: { agent: "claude-code", auth: "api_key", api_key_env: "K" } } }).success).toBe(true);
  });
  it("auth api_key is refused on an agent pairloop can't hand a key to", () => {
    const withPlanner = (planner: Record<string, unknown>, extra: Record<string, unknown> = {}) => configSchema.safeParse({ version: 1, roles: { ...roles, planner }, ...extra });
    const line = "auth api_key works with claude-code, cursor-agent and endpoints";
    for (const agent of ["codex", "gemini", "opencode"]) {
      const r = withPlanner({ agent, auth: "api_key", api_key_env: "K" });
      expect(r.success).toBe(false);
      expect(r.error!.issues.map((i) => [i.path.join("."), i.message])).toContainEqual(["roles.planner.auth", line]);
    }
    // an agent of your own runs whatever it runs, on whatever it is signed in with
    const own = withPlanner({ agent: "mine", auth: "api_key", api_key_env: "K" }, { agents: { mine: { read_only: ["mine", "{prompt_file}"], edit: ["mine", "{prompt_file}"] } } });
    expect(own.error!.issues.map((i) => i.message)).toContain(line);
    expect(withPlanner({ agent: "cursor-agent", auth: "api_key", api_key_env: "K" }).success).toBe(true);
    expect(withPlanner({ endpoint: "https://llm.example/v1", model: "m", auth: "api_key", api_key_env: "K" }).success).toBe(true);
    expect(withPlanner({ agent: "codex", endpoint: "https://llm.example/v1", auth: "api_key", api_key_env: "K" }).success).toBe(true);
    expect(withPlanner({ agent: "codex" }).success).toBe(true);
    // an unknown agent is reported as unknown, not as this
    expect(withPlanner({ agent: "nope", auth: "api_key", api_key_env: "K" }).error!.issues.map((i) => i.message)).not.toContain(line);
  });
  it("auth defaults to login", () => {
    expect(configSchema.parse({ version: 1, roles }).roles.planner.auth).toBe("login");
  });
  it("prices fill missing cache rates from input", () => {
    const c = configSchema.parse({ version: 1, roles, prices: { m: { input: 3, output: 9 }, n: { input: 3, cache_write: 4, cache_read: 0.3, output: 9 } } });
    expect(c.prices.m).toEqual({ input: 3, cache_write: 3, cache_read: 3, output: 9 });
    expect(c.prices.n).toEqual({ input: 3, cache_write: 4, cache_read: 0.3, output: 9 });
    expect(configSchema.parse({ version: 1, roles }).prices).toEqual({});
  });
});

describe("schema: helper", () => {
  it("a helper on the reviewer is accepted, and so is one on the planner", () => {
    const helper = { endpoint: "http://localhost:11434/v1", model: "qwen" };
    const r = configSchema.parse({ version: 1, roles: { ...roles, reviewer: { agent: "claude-code", helper }, planner: { agent: "claude-code", helper } } });
    expect(r.roles.reviewer).toMatchObject({ helper });
    expect(r.roles.planner).toMatchObject({ helper });
  });
});

describe("schema: escalation list", () => {
  const withEscalation = (escalation: unknown) => configSchema.safeParse({ version: 1, roles: { ...roles, escalation } });

  it("none, one role, or a list of one to four roles; escalations is always the list", () => {
    expect(withEscalation("none").data!.escalations).toEqual([]);
    expect(configSchema.parse({ version: 1, roles }).escalations).toEqual([]);
    const one = withEscalation({ agent: "codex" }).data!;
    expect(one.roles.escalation).toMatchObject({ agent: "codex" });
    expect(one.escalations).toEqual([one.roles.escalation]);
    const two = withEscalation([{ agent: "claude-code", model: "opus" }, { agent: "codex" }]).data!;
    expect(Array.isArray(two.roles.escalation)).toBe(true);
    expect(two.escalations.map((e) => e.agent)).toEqual(["claude-code", "codex"]);
    expect(two.escalations[1]!.timeout_s).toBe(1800);
    expect(withEscalation(Array(4).fill({ agent: "codex" })).success).toBe(true);
  });

  it("a list of five entries is refused, and so is an empty one, each in plain words", () => {
    const five = withEscalation(Array(5).fill({ agent: "codex" }));
    expect(five.success).toBe(false);
    expect(configIssues(five.error!)).toEqual([{ path: "roles.escalation", message: "at most 4 escalation entries" }]);
    const empty = withEscalation([]);
    expect(empty.success).toBe(false);
    expect(configIssues(empty.error!)).toEqual([{ path: "roles.escalation", message: "an escalation list needs at least one entry" }]);
  });

  it("a mistake inside an entry is named by the entry's place, counted from 1", () => {
    const r = withEscalation([{ agent: "codex" }, { agent: "codex", timeout_s: "soon" }]);
    expect(configIssues(r.error!)).toEqual([{ path: "roles.escalation[2].timeout_s", message: expect.stringMatching(/expected number/) }]);
    // a single role keeps its plain path
    expect(configIssues(withEscalation({ agent: "codex", timeout_s: "soon" }).error!)[0]!.path).toBe("roles.escalation.timeout_s");
  });

  it("each entry gets the checks a single escalation gets", () => {
    const r = withEscalation([{ agent: "codex" }, { agent: "claude-code", session: "chain" }, { agent: "codex", auth: "api_key", api_key_env: "K" }, { agent: "nope" }]);
    const issues = configIssues(r.error!).map((i) => [i.path, i.message]);
    expect(issues).toContainEqual(["roles.escalation[2].session", "escalation always starts a new session; remove session: chain"]);
    expect(issues).toContainEqual(["roles.escalation[3].auth", "auth api_key works with claude-code, cursor-agent and endpoints"]);
    expect(issues.find(([p]) => p === "roles.escalation[4].agent")?.[1]).toMatch(/unknown agent "nope"/);
  });
});

describe("schema: loop.stuck_on_same_failures", () => {
  it("defaults to true and takes false", () => {
    expect(configSchema.parse({ version: 1, roles }).loop.stuck_on_same_failures).toBe(true);
    expect(configSchema.parse({ version: 1, roles, loop: { max_fix_rounds: 2 } }).loop.stuck_on_same_failures).toBe(true);
    expect(configSchema.parse({ version: 1, roles, loop: { stuck_on_same_failures: false } }).loop.stuck_on_same_failures).toBe(false);
    expect(configSchema.safeParse({ version: 1, roles, loop: { stuck_on_same_failures: "no" } }).success).toBe(false);
  });
});
