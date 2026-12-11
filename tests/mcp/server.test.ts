import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMcpServer } from "../../src/mcp/server.js";
import { acquireLock, latestRun, readStatus } from "../../src/run/store.js";
import { ACCEPT, PLAN, writeConfig, writeScript } from "../commands/helpers.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let scratch: string;
let client: Client;

beforeEach(async () => {
  repo = await makeRepo();
  scratch = await mkdtemp(join(tmpdir(), "pairloop-mcp-"));
  await writeConfig(repo.root);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([startMcpServer({ root: repo.root, transport: a }), client.connect(b)]);
});
afterEach(async () => {
  await client.close();
  vi.unstubAllEnvs();
  await repo.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

async function until(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}
const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");

describe("mcp", () => {
  it("mcp: reports the package version, read from package.json", async () => {
    const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
    expect(client.getServerVersion()?.version).toBe(pkg.version);
    const src = await readFile(new URL("../../src/mcp/server.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/version:\s*["'`]\d/);
  });

  it("mcp: lists three tools with input schemas", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["pairloop_resume", "pairloop_run", "pairloop_status"]);
    const run = tools.find((t) => t.name === "pairloop_run")!;
    expect(run.inputSchema.required).toEqual(["prompt"]);
    expect(Object.keys(run.inputSchema.properties ?? {})).toEqual(["prompt", "worktree", "allow_failing_tests", "workspace"]);
    expect(Object.keys(tools.find((t) => t.name === "pairloop_status")!.inputSchema.properties ?? {})).toEqual(["run", "workspace"]);
  });

  it("mcp: pairloop_run returns summary, exit code and run id", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    const lines: string[] = [];
    client.setNotificationHandler(
      (await import("@modelcontextprotocol/sdk/types.js")).LoggingMessageNotificationSchema,
      async (n) => void lines.push(String(n.params.data)),
    );
    const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text).toMatch(/accepted/);
    expect(text).toMatch(/exit code: 0/);
    expect(text).toMatch(/run: \S+/);
    expect(text).toMatch(/Files changed:\n[^\n]*out\.txt[^\n]*\n[^\n]*1 file changed[^\n]*\nReview the changes with git status and git diff, then commit when you're happy\.\nexit code: 0/);
    expect(lines.some((l) => /\[plan\]/.test(l))).toBe(true);
  });

  it("mcp: pairloop_run with worktree true reports the worktree path", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file", worktree: true } });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    const id = /run: (\S+)/.exec(text)![1]!;
    const tree = join(repo.root, ".pairloop", "worktrees", id);
    expect(text).toContain(`Worktree: ${tree}`);
    expect(text).toContain(`pairloop apply ${id}`);
    expect(text).toMatch(/Files changed:\n[^\n]*out\.txt[\s\S]*Worktree: [\s\S]*\nTake the changes: pairloop apply \S+ · drop them: pairloop discard \S+\nexit code: 0/);
    expect(existsSync(join(tree, "out.txt"))).toBe(true);
    expect(existsSync(join(repo.root, "out.txt"))).toBe(false);
    expect((await readStatus(join(repo.root, ".pairloop", "runs", id))).worktree).toBe(tree);
  });

  it("mcp: progress notifications keep a client with a short timeout and reset-on-progress waiting until the run ends", async () => {
    const file = join(scratch, "slow-script.json");
    await writeFile(
      file,
      JSON.stringify({
        planner: [{ delayMs: 500, output: PLAN }],
        implementer: [{ delayMs: 500, write: { "out.txt": "hello\n" } }],
        reviewer: [{ delayMs: 500, output: ACCEPT }],
      }),
    );
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", file);
    const progress: { progress: number; message?: string }[] = [];
    const started = Date.now();
    const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } }, undefined, {
      timeout: 900,
      resetTimeoutOnProgress: true,
      onprogress: (p) => void progress.push(p),
    });
    expect(Date.now() - started).toBeGreaterThan(900);
    expect(textOf(r)).toMatch(/exit code: 0/);
    expect(progress.length).toBeGreaterThan(2);
    expect(progress.map((p) => p.progress)).toEqual(progress.map((_, i) => i + 1));
    expect(progress[0]!.message).toMatch(/\[plan\]/);
  });

  it("mcp: error result arrives after all progress notifications", async () => {
    // an unknown config key logs a warning; the dirty tree then refuses the run
    await writeConfig(repo.root, "bogus_key: 1");
    await writeFile(join(repo.root, "dirty.txt"), "x");
    // a server whose notifications are slow, so the queue is still pending when the run errors
    const slow = new Client({ name: "slow", version: "0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const realSend = a.send.bind(a);
    a.send = async (msg, o) => {
      if (!("id" in msg)) await new Promise((r) => setTimeout(r, 60));
      return realSend(msg, o);
    };
    await Promise.all([startMcpServer({ root: repo.root, transport: a }), slow.connect(b)]);
    const order: string[] = [];
    const { LoggingMessageNotificationSchema } = await import("@modelcontextprotocol/sdk/types.js");
    slow.setNotificationHandler(LoggingMessageNotificationSchema, async () => void order.push("log"));
    try {
      const r = await slow.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } });
      order.push("result");
      await slow.ping();
      await new Promise((r) => setTimeout(r, 200));
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("uncommitted changes");
      expect(order.filter((o) => o === "log").length).toBeGreaterThan(0);
      expect(order.at(-1)).toBe("result");
    } finally {
      await slow.close();
    }
  });

  it("mcp: outside a git repository the server still serves, and every tool says to open a project folder", async () => {
    const outside = await realpath(await mkdtemp(join(tmpdir(), "pairloop-norepo-")));
    vi.stubEnv("GIT_CEILING_DIRECTORIES", dirname(outside));
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: "test", version: "0" });
    try {
      await Promise.all([startMcpServer({ root: outside, transport: a }), c.connect(b)]);
      expect((await c.listTools()).tools).toHaveLength(3);
      for (const [name, args] of [["pairloop_run", { prompt: "write a file" }], ["pairloop_status", {}], ["pairloop_resume", {}]] as const) {
        const r = await c.callTool({ name, arguments: args });
        expect(r.isError, name).toBe(true);
        expect(textOf(r), name).toBe("not in a git repository — open a project folder");
      }
      expect(existsSync(join(outside, ".pairloop"))).toBe(false);
    } finally {
      await c.close();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("mcp: pairloop_run while a run holds the lock returns an error result naming the active run", async () => {
    const release = await acquireLock(repo.root, "20260101-000000-abcd");
    try {
      const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("20260101-000000-abcd");
    } finally {
      await release();
    }
  });

  it("mcp: pairloop_status with no runs says so", async () => {
    const r = await client.callTool({ name: "pairloop_status", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toBe("no runs yet");
  });

  it("mcp: one-word prompt is refused", async () => {
    const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "status" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/did you mean/);
  });

  it("mcp: cancelling a blocking pairloop_run stops it, saves it interrupted and frees the lock", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch, [{ delayMs: 30000, output: PLAN }]));
    const ac = new AbortController();
    const call = client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } }, undefined, { signal: ac.signal });
    const settled = call.then(() => "done", () => "cancelled");
    await until(() => existsSync(join(repo.root, ".pairloop", "lock")));
    ac.abort();
    expect(await settled).toBe("cancelled");
    await until(() => !existsSync(join(repo.root, ".pairloop", "lock")));
    expect(existsSync(join(repo.root, ".pairloop", "lock"))).toBe(false);
    const id = (await latestRun(repo.root))!;
    expect((await readStatus(join(repo.root, ".pairloop", "runs", id))).state).toBe("interrupted");
  });

  it("mcp: stdin ending mid-run aborts the run and frees the lock", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch, [{ delayMs: 30000, output: PLAN }]));
    const stdin = new PassThrough();
    const served = startMcpServer({ root: repo.root, stdin, stdout: new PassThrough() });
    const send = (m: unknown) => stdin.write(JSON.stringify(m) + "\n");
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "pairloop_run", arguments: { prompt: "write a file" } } });
    expect(await until(() => existsSync(join(repo.root, ".pairloop", "lock")))).toBe(true);
    stdin.end();
    await served;
    await until(() => !existsSync(join(repo.root, ".pairloop", "lock")));
    expect(existsSync(join(repo.root, ".pairloop", "lock"))).toBe(false);
    const id = (await latestRun(repo.root))!;
    expect((await readStatus(join(repo.root, ".pairloop", "runs", id))).state).toBe("interrupted");
  });

  it("mcp: pairloop_status names a run, and refuses an unknown or invalid id", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    const ran = textOf(await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } }));
    const id = /run: (\S+)/.exec(ran)![1]!;
    const ok = await client.callTool({ name: "pairloop_status", arguments: { run: id } });
    expect(ok.isError).toBeFalsy();
    expect(textOf(ok)).toContain(`run: ${id}`);
    const missing = await client.callTool({ name: "pairloop_status", arguments: { run: "20200101-000000-dead" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/no run named/);
    const bad = await client.callTool({ name: "pairloop_status", arguments: { run: "../etc" } });
    expect(bad.isError).toBe(true);
    expect(textOf(bad)).toMatch(/no run named/);
  });

  it("mcp: pairloop_resume with no runs, an unknown run, and an accepted run all return errors", async () => {
    const none = await client.callTool({ name: "pairloop_resume", arguments: {} });
    expect(none.isError).toBe(true);
    expect(textOf(none)).toMatch(/no runs to resume/);
    const missing = await client.callTool({ name: "pairloop_resume", arguments: { run: "20200101-000000-dead" } });
    expect(missing.isError).toBe(true);
    expect(textOf(missing)).toMatch(/no run named/);
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    await client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } });
    const done = await client.callTool({ name: "pairloop_resume", arguments: {} });
    expect(done.isError).toBe(true);
    expect(textOf(done)).toMatch(/nothing to resume/);
  });

  it("mcp: pairloop_resume continues an interrupted run", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch, [{ delayMs: 30000, output: PLAN }]));
    const ac = new AbortController();
    const call = client.callTool({ name: "pairloop_run", arguments: { prompt: "write a file" } }, undefined, { signal: ac.signal });
    const settled = call.catch(() => "cancelled");
    await until(() => existsSync(join(repo.root, ".pairloop", "lock")));
    ac.abort();
    await settled;
    await until(() => !existsSync(join(repo.root, ".pairloop", "lock")));
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    const r = await client.callTool({ name: "pairloop_resume", arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toMatch(/exit code: 0/);
  });
});
