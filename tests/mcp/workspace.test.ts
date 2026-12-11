import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startMcpServer } from "../../src/mcp/server.js";
import { readStatus } from "../../src/run/store.js";
import type { Workspace } from "../../src/workspace/file.js";
import { makeWorkspace } from "../helpers/workspace.js";

const PLAN = `## Goal\nChange both.\n\n## Files\n- \`api/a.txt\`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- \`node -v\`\n\n## Difficulty\neasy\n`;
const ACCEPT = JSON.stringify({ verdict: "accept", summary: "looks right", findings: [] });

let made: Awaited<ReturnType<typeof makeWorkspace>>;
let ws: Workspace;
let scratch: string;
let client: Client;

beforeEach(async () => {
  made = await makeWorkspace();
  ws = made.ws;
  scratch = await mkdtemp(join(tmpdir(), "pairloop-mcpws-"));
  const script = join(scratch, "fake-script.json");
  await writeFile(script, JSON.stringify({ planner: [{ output: PLAN }], implementer: [{ write: { "api/a.txt": "a\n", "web/w.txt": "w\n" } }], reviewer: [{ output: ACCEPT }] }));
  vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", script);
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  // the client was started in the workspace folder, which is not a git repo
  await Promise.all([startMcpServer({ root: ws.folder, transport: a }), client.connect(b)]);
});
afterEach(async () => {
  await client.close();
  vi.unstubAllEnvs();
  await made.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");

describe("mcp in a workspace", () => {
  it("ws mcp: pairloop_run with workspace reports members", async () => {
    const { tools } = await client.listTools();
    for (const name of ["pairloop_run", "pairloop_status", "pairloop_resume"]) {
      expect(Object.keys(tools.find((t) => t.name === name)!.inputSchema.properties ?? {}), name).toContain("workspace");
    }
    const r = await client.callTool({ name: "pairloop_run", arguments: { prompt: "change both repos", workspace: "shop.code-workspace" } });
    const text = textOf(r);
    expect(r.isError, text).toBeFalsy();
    expect(text).toMatch(/exit code: 0/);
    const id = /run: (\S+)/.exec(text)![1]!;
    expect(text).toMatch(/Files changed:\napi:\n[^\n]*a\.txt[\s\S]*web:\n[^\n]*w\.txt/);
    const status = await readStatus(join(ws.stateDir, "runs", id));
    expect(status.members?.map((m) => m.name)).toEqual(["api", "web"]);
    // nothing landed in the members' own trees
    expect(existsSync(join(ws.folder, "api", "a.txt"))).toBe(false);

    const st = await client.callTool({ name: "pairloop_status", arguments: { workspace: ws.file } });
    expect(st.isError, textOf(st)).toBeFalsy();
    expect(textOf(st)).toContain(id);
    expect(textOf(st)).toContain("api");
    expect(textOf(st)).toContain("web");

    const again = await client.callTool({ name: "pairloop_resume", arguments: { workspace: ws.file } });
    expect(again.isError).toBe(true);
    expect(textOf(again)).toContain(`run ${id} was accepted`);
  });

  it("ws mcp: a workspace picked without being named is named in every result", async () => {
    const line = `using workspace ${ws.file} (the only .code-workspace file here)`;
    const st = await client.callTool({ name: "pairloop_status", arguments: {} });
    expect(textOf(st).split("\n")[0]).toBe(line);
    const res = await client.callTool({ name: "pairloop_resume", arguments: {} });
    expect(textOf(res).split("\n")[0]).toBe(line);
    const run = await client.callTool({ name: "pairloop_run", arguments: { prompt: "change both repos" } });
    expect(run.isError, textOf(run)).toBeFalsy();
    expect(textOf(run).split("\n")[0]).toBe(line);
    // named outright, there is nothing to announce
    const named = await client.callTool({ name: "pairloop_status", arguments: { workspace: ws.file } });
    expect(textOf(named)).not.toContain("using workspace");
  });

  it("ws mcp: a workspace path that isn't a workspace file is an error result, not a crash", async () => {
    const r = await client.callTool({ name: "pairloop_status", arguments: { workspace: "nope.code-workspace" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("can't read the workspace file");
  });
});
