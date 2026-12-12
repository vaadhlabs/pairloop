import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandAgent } from "../../src/agents/command.js";
import { EndpointAgent } from "../../src/agents/endpoint.js";
import { FakeAgent } from "../../src/agents/fake.js";
import { PRESETS } from "../../src/agents/presets.js";
import { SESSION_GONE, newSessionId, supportsSessions } from "../../src/agents/session.js";
import type { AgentTask } from "../../src/agents/types.js";
import type { RoleConfig } from "../../src/config/schema.js";

const bin = [process.execPath, fileURLToPath(new URL("../fixtures/bin/session-agent.mjs", import.meta.url))];
const rc: RoleConfig = { agent: "claude-code", timeout_s: 60 };
const dirs: string[] = [];
afterEach(async () => {
  delete process.env.SESSION_LOG;
  delete process.env.SESSION_FAIL_ONCE;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(session?: AgentTask["session"]): Promise<{ task: AgentTask; log: () => Promise<string[][]> }> {
  const dir = await mkdtemp(join(tmpdir(), "pairloop-sess-"));
  dirs.push(dir);
  const promptFile = join(dir, "prompt.md");
  await writeFile(promptFile, "do it");
  const file = join(dir, "log.jsonl");
  process.env.SESSION_LOG = file;
  const log = async () => (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
  return { task: { role: "implementer", mode: "edit", cwd: dir, runDir: dir, promptFile, systemText: "", timeoutMs: 20000, ...(session ? { session } : {}) }, log };
}
const claude = () => new CommandAgent("claude-code", PRESETS["claude-code"]!, rc, bin);

describe("sessions", () => {
  it("claude starts a session with --session-id and resumes with --resume", async () => {
    const a = await setup({ id: "u1", resume: false });
    const res1 = await claude().run(a.task);
    const b = await setup({ id: "u1", resume: true });
    const res2 = await claude().run(b.task);
    expect((await a.log())[0]).toEqual(expect.arrayContaining(["--session-id", "u1"]));
    expect((await b.log())[0]).toEqual(expect.arrayContaining(["--resume", "u1"]));
    expect(res1.session).toEqual({ id: "u1", resumed: false });
    expect(res2.session).toEqual({ id: "u1", resumed: true });
  });

  it("a claude fork takes the new id from the JSON", async () => {
    const { task, log } = await setup({ id: "", resume: false, forkFrom: "p1" });
    const res = await claude().run(task);
    expect((await log())[0]).toEqual(expect.arrayContaining(["--resume", "p1", "--fork-session"]));
    expect(res.session).toEqual({ id: "f9", resumed: false });
  });

  it("a fork whose reply has no session_id returns no session", async () => {
    const { task } = await setup({ id: "", resume: false, forkFrom: "p1" });
    process.env.SESSION_NO_ID = "1";
    const res = await claude().run(task);
    delete process.env.SESSION_NO_ID;
    expect(res.ok).toBe(true);
    expect(res.session).toBeUndefined();
  });

  it("a resumed call whose session is gone runs once with a new session, and both calls are counted", async () => {
    const { task, log } = await setup({ id: "u1", resume: true });
    process.env.SESSION_FAIL_ONCE = join(task.cwd, "failed-once");
    const res = await claude().run(task);
    expect(res.ok).toBe(true);
    expect(res.session?.fellBack).toBe(true);
    expect(res.session?.resumed).toBe(false);
    expect(res.session?.id).not.toBe("u1");
    const calls = await log();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(expect.arrayContaining(["--session-id", res.session!.id]));
    expect(res.costUsd).toBeCloseTo(0.03);
    expect(res.usage?.input).toBe(15);
    expect(res.usage?.output).toBe(3);
  });

  it("a fork whose planner session is gone falls back to a plain new session, without --fork-session", async () => {
    const { task, log } = await setup({ id: "", resume: false, forkFrom: "p-gone" });
    process.env.SESSION_FAIL_ONCE = join(task.cwd, "failed-once");
    const res = await claude().run(task);
    expect(res.ok).toBe(true);
    expect(res.session).toEqual({ id: expect.stringMatching(/^[0-9a-f-]{36}$/), resumed: false, fellBack: true });
    const calls = await log();
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(expect.arrayContaining(["--resume", "p-gone", "--fork-session"]));
    expect(calls[1]).toEqual(expect.arrayContaining(["--session-id", res.session!.id]));
    expect(calls[1]).not.toContain("--fork-session");
    expect(calls[1]).not.toContain("p-gone");
    expect(res.costUsd).toBeCloseTo(0.03);
  });

  it("gone-session wording on stdout alone is not a gone session: stdout can quote anything", async () => {
    const { task, log } = await setup({ id: "u1", resume: true });
    const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc, [process.execPath, "-e", "console.log('your session has expired'); process.exit(1)", "--"]);
    const res = await agent.run(task);
    expect(res.ok).toBe(false);
    expect(res.session).toEqual({ id: "u1", resumed: true });
    expect(await log()).toHaveLength(0);
  });

  it("gone-session wording in claude's JSON error counts", async () => {
    const { task } = await setup({ id: "u1", resume: true });
    const reply = JSON.stringify({ is_error: true, result: "No conversation found with session ID: u1" });
    const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc, [process.execPath, "-e", `if (process.argv.includes("--resume")) { console.log(${JSON.stringify(reply)}); process.exit(1) } console.log(JSON.stringify({ result: "ok" }))`, "--"]);
    const res = await agent.run(task);
    expect(res.ok).toBe(true);
    expect(res.session?.fellBack).toBe(true);
  });

  it("a timed-out or stopped call is never retried as a gone session", async () => {
    const { task, log } = await setup({ id: "u1", resume: true });
    const ctl = new AbortController();
    ctl.abort();
    process.env.SESSION_FAIL_ONCE = join(task.cwd, "failed-once");
    const res = await claude().run({ ...task, signal: ctl.signal });
    expect(res.ok).toBe(false);
    expect(res.session?.fellBack).toBeUndefined();
    expect((await log()).length).toBeLessThanOrEqual(1);
  });

  it("a failed resume that isn't a gone session is not retried", async () => {
    const { task, log } = await setup({ id: "u1", resume: true });
    const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc, [process.execPath, "-e", "console.error('boom'); process.exit(1)", "--"]);
    const res = await agent.run(task);
    expect(res.ok).toBe(false);
    expect(res.session).toEqual({ id: "u1", resumed: true });
    expect(await log()).toHaveLength(0);
  });

  it("a call without a session reports none and passes no session flag", async () => {
    const { task, log } = await setup();
    const res = await claude().run(task);
    expect(res.session).toBeUndefined();
    expect((await log())[0]).not.toContain("--session-id");
  });

  it("cursor-agent resumes with --resume, and its ids come from create-chat", async () => {
    const { task, log } = await setup({ id: "c1", resume: true });
    const agent = new CommandAgent("cursor-agent", PRESETS["cursor-agent"]!, { ...rc, agent: "cursor-agent" }, bin);
    await agent.run(task);
    expect((await log())[0]).toEqual(expect.arrayContaining(["--resume", "c1"]));
    const create = PRESETS["cursor-agent"]!.sessions!.create!;
    expect(create.argv).toEqual(["create-chat"]);
    expect(create.parse("\n 6e0b6868-4fe5-4125-9680-707af638f135 \n")).toBe("6e0b6868-4fe5-4125-9680-707af638f135");
    expect(create.parse("  \n")).toBeNull();
  });

  it("an endpoint agent does not support sessions; command agents with a session preset do", () => {
    expect(supportsSessions(new EndpointAgent({ endpoint: "http://localhost:1/v1", model: "m" }))).toBe(false);
    expect(supportsSessions(claude())).toBe(true);
    expect(supportsSessions(new CommandAgent("gemini", PRESETS.gemini!, rc))).toBe(false);
  });

  it("newSessionId is a UUID for claude and the scripted id for the fake agent", async () => {
    expect(await newSessionId(claude(), "/")).toMatch(/^[0-9a-f-]{36}$/);
    expect(await newSessionId(new FakeAgent([], { sessions: true }), "/")).toBe("fake-1");
    await expect(newSessionId(new FakeAgent([]), "/")).rejects.toThrow(/does not support sessions/);
  });

  it("SESSION_GONE matches the wording of a lost session and not a plain failure", () => {
    expect(SESSION_GONE.test("No conversation found with session ID: u1")).toBe(true);
    expect(SESSION_GONE.test("Error: chat 123 does not exist")).toBe(true);
    expect(SESSION_GONE.test("rate limit exceeded")).toBe(false);
  });
});
