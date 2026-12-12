import { describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import type { AgentResult } from "../../src/agents/types.js";
import { configSchema, type Config } from "../../src/config/schema.js";
import { chains, dropSessions, recordSession, sessionFor } from "../../src/run/sessions.js";
import type { Status } from "../../src/run/store.js";
import type { StepContext } from "../../src/steps/plan.js";

const roles = {
  planner: { agent: "claude-code" },
  implementer: { agent: "claude-code" },
  reviewer: { agent: "claude-code" },
};
const parse = (extra: Record<string, unknown> = {}, r: Record<string, unknown> = roles): Config => configSchema.parse({ version: 1, roles: r, ...extra });
const status = (): Status => ({ id: "r1", prompt: "p", state: "running", step: "plan", round: 0, replans: 0, verdicts: [], snapshots: {}, started_at: "", updated_at: "", base_ref: "" });
const result = (session?: AgentResult["session"]): AgentResult => ({ ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 0, ...(session ? { session } : {}) });

describe("session config", () => {
  it("sessions defaults to fresh, and a role's session overrides it", () => {
    expect(parse().sessions).toBe("fresh");
    expect(parse().roles.reviewer.session).toBeUndefined();
    const c = parse({ sessions: "chain" }, { ...roles, planner: { agent: "claude-code", session: "fresh" } });
    expect(c.sessions).toBe("chain");
    expect(c.roles.planner.session).toBe("fresh");
  });

  it("escalation can't chain: it always starts a new session", () => {
    const r = configSchema.safeParse({ version: 1, roles: { ...roles, escalation: { agent: "codex", session: "chain" } } });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toMatch(/escalation always starts a new session/);
  });
});

describe("chains", () => {
  const can = new FakeAgent([], { sessions: true });
  const cannot = new FakeAgent([]);
  it("is true only when the role's mode is chain and the agent has sessions", () => {
    expect(chains(parse(), "reviewer", can)).toBe(false);
    expect(chains(parse({ sessions: "chain" }), "reviewer", can)).toBe(true);
    expect(chains(parse({ sessions: "chain" }), "reviewer", cannot)).toBe(false);
    const one = parse({}, { ...roles, reviewer: { agent: "claude-code", session: "chain" } });
    expect(chains(one, "reviewer", can)).toBe(true);
    expect(chains(one, "planner", can)).toBe(false);
    const off = parse({ sessions: "chain" }, { ...roles, planner: { agent: "claude-code", session: "fresh" } });
    expect(chains(off, "planner", can)).toBe(false);
    expect(chains(off, "implementer", can)).toBe(true);
  });
});

describe("sessionFor and recordSession", () => {
  const ctx = (config: Config, agent: FakeAgent): StepContext =>
    ({ root: "/tmp", members: [], runDir: "/tmp", config, status: status(), agents: { planner: agent, implementer: agent, reviewer: agent, escalation: null }, log: () => {} }) as StepContext;

  it("gives nothing when the role doesn't chain", async () => {
    expect(await sessionFor(ctx(parse(), new FakeAgent([], { sessions: true })), "reviewer")).toBeUndefined();
    expect(await sessionFor(ctx(parse({ sessions: "chain" }), new FakeAgent([])), "reviewer")).toBeUndefined();
  });

  it("starts a new session, then resumes the one recorded", async () => {
    const c = ctx(parse({ sessions: "chain" }), new FakeAgent([], { sessions: true }));
    expect(await sessionFor(c, "reviewer")).toEqual({ id: "fake-1", resume: false });
    recordSession(c.status, "reviewer", result({ id: "fake-1", resumed: false }));
    expect(c.status.sessions).toEqual({ reviewer: "fake-1" });
    expect(await sessionFor(c, "reviewer")).toEqual({ id: "fake-1", resume: true });
    // a fall-back's new session replaces the one that was gone
    recordSession(c.status, "reviewer", result({ id: "fake-9", resumed: false, fellBack: true }));
    expect(await sessionFor(c, "reviewer")).toEqual({ id: "fake-9", resume: true });
  });

  it("runs without a session when a new one can't be started", async () => {
    const agent = new FakeAgent([], { sessions: true });
    Object.defineProperty(agent, "sessions", { value: { newId: async () => { throw new Error("create-chat failed"); } } });
    const lines: string[] = [];
    const c = { ...ctx(parse({ sessions: "chain" }), agent), log: (m: string) => lines.push(m) } as StepContext;
    expect(await sessionFor(c, "implementer")).toBeUndefined();
    expect(lines).toEqual(["warning: could not start a session for the implementer (create-chat failed); this call starts without one"]);
  });

  it("a result with no session records nothing", () => {
    const s = status();
    recordSession(s, "planner", result());
    expect(s).not.toHaveProperty("sessions");
  });
});

describe("dropSessions", () => {
  it("drops the roles named and keeps the planner's", () => {
    const s = status();
    s.sessions = { planner: "p", implementer: "i", reviewer: "r" };
    dropSessions(s, ["implementer", "reviewer"]);
    expect(s.sessions).toEqual({ planner: "p" });
  });

  it("leaves no empty sessions key behind", () => {
    const s = status();
    s.sessions = { reviewer: "r" };
    dropSessions(s, ["implementer", "reviewer"]);
    expect(s).not.toHaveProperty("sessions");
    dropSessions(s, ["reviewer"]);
    expect(s).not.toHaveProperty("sessions");
  });
});
