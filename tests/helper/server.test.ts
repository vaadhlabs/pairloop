import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startHelperServer } from "../../src/helper/server.js";
import { makeRepo } from "../helpers/repo.js";

type Seen = { headers: Record<string, unknown>; body: any };
const KEY = "sk-helper-secret-123456";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
let server: Server;
let seen: Seen[];
let reply: (s: Seen) => string;
let usage: Record<string, number> | undefined;
let client: Client;

const textOf = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");

async function connect(extra: Record<string, unknown> = {}) {
  await writeFile(
    join(runDir, "helper.json"),
    JSON.stringify({ root: repo.root, endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "tiny", api: "openai", api_key_env: "PAIRLOOP_TEST_HELPER_KEY", ...extra }),
  );
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: "test", version: "0" });
  await Promise.all([startHelperServer({ runDir, transport: a }), client.connect(b)]);
}

beforeEach(async () => {
  repo = await makeRepo();
  runDir = await mkdtemp(join(tmpdir(), "pairloop-helper-"));
  await mkdir(join(repo.root, "src"));
  await writeFile(join(repo.root, "src/a.ts"), "export const alpha = 1;\n");
  await writeFile(join(repo.root, "src/b.ts"), "export const beta = 2;\n");
  await writeFile(join(repo.root, ".gitignore"), ".env\nsecrets/\n");
  await writeFile(join(repo.root, ".env"), "TOP_SECRET_VALUE=hunter2\n");
  await mkdir(join(repo.root, "secrets"));
  await writeFile(join(repo.root, "secrets/k.txt"), "TOP_SECRET_VALUE=in-secrets-dir\n");
  seen = [];
  reply = () => "the helper answer";
  usage = undefined;
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s: Seen = { headers: req.headers, body: JSON.parse(raw) };
      seen.push(s);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: reply(s) } }], ...(usage ? { usage } : {}) }));
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  vi.stubEnv("PAIRLOOP_TEST_HELPER_KEY", KEY);
});
afterEach(async () => {
  await client?.close();
  vi.unstubAllEnvs();
  await new Promise((r) => server.close(r));
  await repo.cleanup();
  await rm(runDir, { recursive: true, force: true });
});

describe("helper", () => {
  it("helper: lists two tools", async () => {
    await connect();
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["helper_read", "helper_search"]);
    expect(tools.find((t) => t.name === "helper_search")!.inputSchema.required).toEqual(["question"]);
    expect(tools.find((t) => t.name === "helper_read")!.inputSchema.required).toEqual(["paths"]);
  });

  it("helper: search sends visible file contents and returns the answer", async () => {
    await connect();
    const r = await client.callTool({ name: "helper_search", arguments: { question: "what is alpha?", paths: ["src/a.ts"] } });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toBe("the helper answer");
    const user = seen[0]!.body.messages.at(-1).content as string;
    expect(user).toContain("what is alpha?");
    expect(user).toContain("export const alpha = 1;");
    expect(user).not.toContain("beta");
    expect(seen[0]!.body.model).toBe("tiny");
  });

  it("helper: search without paths sends the visible file list only", async () => {
    await connect();
    await client.callTool({ name: "helper_search", arguments: { question: "where is beta?" } });
    const user = seen[0]!.body.messages.at(-1).content as string;
    expect(user).toContain("src/b.ts");
    expect(user).not.toContain("export const beta");
    expect(user).not.toContain(".env");
    expect(user).not.toContain("secrets/k.txt");
  });

  it("helper: ignored path is refused and its contents never reach the stub", async () => {
    await connect();
    const s = await client.callTool({ name: "helper_search", arguments: { question: "q", paths: ["src/a.ts", ".env", "secrets/k.txt", "nope.ts"] } });
    expect(textOf(s)).toContain(".env: ignored by git");
    expect(textOf(s)).toContain("secrets/k.txt: ignored by git");
    expect(textOf(s)).toContain("nope.ts: does not exist");
    const rd = await client.callTool({ name: "helper_read", arguments: { paths: [".env", "../outside"] } });
    expect(rd.isError).toBe(true);
    expect(textOf(rd)).toContain(".env: ignored by git");
    expect(textOf(rd)).toContain("../outside: outside the project root");
    const all = JSON.stringify(seen.map((x) => x.body));
    expect(all).not.toContain("hunter2");
    expect(all).not.toContain("in-secrets-dir");
    // helper_read with nothing showable never calls the model
    expect(seen).toHaveLength(1);
  });

  it("helper: read summarises visible files and lists refused ones", async () => {
    await connect();
    const r = await client.callTool({ name: "helper_read", arguments: { paths: ["src/a.ts", "src/b.ts", ".env"] } });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("the helper answer");
    expect(textOf(r)).toContain(".env: ignored by git");
    const user = seen[0]!.body.messages.at(-1).content as string;
    expect(user).toContain("alpha");
    expect(user).toContain("beta");
  });

  it("helper: key is sent as Bearer and never appears in results", async () => {
    reply = () => `echoing ${KEY} back`;
    await connect();
    const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(textOf(r)).not.toContain(KEY);
    expect(textOf(r)).toContain("[redacted]");
    // a failing endpoint that echoes the key
    await new Promise((x) => server.close(x));
    server = createServer((req, res) => {
      res.writeHead(500);
      res.end(`bad key ${KEY}`);
    });
    await new Promise<void>((x) => server.listen(0, "127.0.0.1", x));
    await client.close();
    await connect();
    const e = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(e.isError).toBe(true);
    expect(textOf(e)).not.toContain(KEY);
    const log = await readFile(join(runDir, "log.jsonl"), "utf8");
    expect(log).not.toContain(KEY);
  });

  it("helper: a dummy key like ollama doesn't garble an answer; a long key is still redacted", async () => {
    vi.stubEnv("PAIRLOOP_TEST_HELPER_KEY", "ollama");
    reply = () => "run ollama serve first";
    await connect();
    const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(textOf(r)).toBe("run ollama serve first");
    await client.close();
    vi.stubEnv("PAIRLOOP_TEST_HELPER_KEY", KEY);
    reply = () => `the key is ${KEY}`;
    await connect();
    const r2 = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(textOf(r2)).toBe("the key is [redacted]");
  });

  it("helper: a decoded userinfo password echoed in an answer is redacted", async () => {
    reply = () => "the password is p@ssw0rd-long";
    await connect({ endpoint: `http://u:p%40ssw0rd-long@127.0.0.1:${(server.address() as AddressInfo).port}/v1`, api_key_env: null });
    const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(r.isError).toBeFalsy();
    expect(textOf(r)).toContain("[redacted]");
    expect(textOf(r)).not.toContain("p@ssw0rd-long");
    expect(seen[0]!.headers.authorization).toMatch(/^Basic /);
  });

  it("helper: helper.json step is used for log entries, build by default", async () => {
    await connect({ step: "escalate" });
    await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    const lines = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].step).toBe("escalate");
  });

  it("helper: a missing key variable is an error result", async () => {
    vi.stubEnv("PAIRLOOP_TEST_HELPER_KEY", "");
    await connect();
    const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toContain("PAIRLOOP_TEST_HELPER_KEY is not set");
    expect(seen).toHaveLength(0);
  });

  it("helper: each call is logged with role helper", async () => {
    await connect();
    await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    await client.callTool({ name: "helper_read", arguments: { paths: ["src/a.ts"] } });
    const lines = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l.role).toBe("helper");
      expect(l.agent).toBe("tiny");
      expect(l.exit).toBe(0);
      expect(l.step).toBe("build");
    }
    expect(lines[0].note).toMatch(/helper_search/);
    expect(lines[1].note).toMatch(/helper_read/);
  });

  it("helper: refuses a run folder without helper.json", async () => {
    const [a] = InMemoryTransport.createLinkedPair();
    await expect(startHelperServer({ runDir, transport: a })).rejects.toThrow(/helper\.json not found/);
    await expect(startHelperServer({ runDir: join(runDir, "missing"), transport: a })).rejects.toThrow(/run folder not found/);
  });
});

describe("helper command", () => {
  const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

  it("helper: hidden from top-level help; refuses a missing run folder or helper.json with exit 1", async () => {
    const help = await execa("node", [cli, "--help"]);
    expect(help.stdout).not.toMatch(/\bhelper\b/);
    const none = await execa("node", [cli, "helper", "--run-dir", join(runDir, "nope")], { reject: false });
    expect(none.exitCode).toBe(1);
    expect(none.stderr).toMatch(/run folder not found/);
    expect(none.stdout).toBe("");
    const empty = await execa("node", [cli, "helper", "--run-dir", runDir], { reject: false });
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toMatch(/helper\.json not found/);
  });

  it("helper: serves over real stdio and exits when input ends", async () => {
    await connect();
    await client.close();
    const t = new StdioClientTransport({ command: "node", args: [cli, "helper", "--run-dir", runDir], env: { ...process.env, PAIRLOOP_TEST_HELPER_KEY: KEY } as Record<string, string>, stderr: "pipe" });
    const c = new Client({ name: "t", version: "0" });
    await c.connect(t);
    const r = await c.callTool({ name: "helper_read", arguments: { paths: ["src/a.ts"] } });
    expect(textOf(r)).toContain("the helper answer");
    await c.close();
  });
});

describe("helper wiring in the built package", () => {
  it("helper: the built cliEntry() points at an existing dist/cli.js", async () => {
    const { existsSync } = await import("node:fs");
    const wire = (await import(new URL("../../dist/helper/wire.js", import.meta.url).href)) as { cliEntry(): string };
    const entry = wire.cliEntry();
    expect(existsSync(entry)).toBe(true);
    expect(entry.replace(/\\/g, "/")).toMatch(/dist\/cli\.js$/);
  });

  it("helper: a call to a hosted endpoint is logged with its tokens and price", async () => {
    usage = { prompt_tokens: 1000, completion_tokens: 100 };
    // 0.0.0.0 reaches the fake server but is not a local address to pairloop, so the call is priced like a hosted one
    await connect({ endpoint: `http://0.0.0.0:${(server.address() as AddressInfo).port}/v1`, model: "glm-5.3" });
    await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")[0]!);
    expect(entry).toMatchObject({ role: "helper", model: "glm-5.3", priced: "table", tokens: { input: 1000, output: 100 } });
    expect(entry.cost_usd).toBeCloseTo((1000 * 1.4) / 1e6 + (100 * 4.4) / 1e6, 8);
    expect(entry.cash_usd).toBeCloseTo(entry.cost_usd, 12);
  });

  it("helper: a local endpoint is logged at no cost", async () => {
    usage = { prompt_tokens: 1000, completion_tokens: 100 };
    await connect();
    await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")[0]!);
    expect(entry).toMatchObject({ priced: "local", cost_usd: 0, cash_usd: 0 });
  });

  it("helper: an empty reply that spent tokens is still logged with its cost", async () => {
    usage = { prompt_tokens: 1000, completion_tokens: 100 };
    reply = () => "";
    await connect({ endpoint: `http://0.0.0.0:${(server.address() as AddressInfo).port}/v1`, model: "glm-5.3" });
    const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    expect(r.isError).toBe(true);
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")[0]!);
    expect(entry).toMatchObject({ exit: 1, priced: "table", tokens: { input: 1000, output: 100 } });
    expect(entry.cost_usd).toBeGreaterThan(0);
  });

  it("helper: cash goes to the day ledger in spend_dir, which helper.json names", async () => {
    usage = { prompt_tokens: 1000, completion_tokens: 100 };
    const spend = join(runDir, "project-state");
    await connect({ endpoint: `http://0.0.0.0:${(server.address() as AddressInfo).port}/v1`, model: "glm-5.3", spend_dir: spend });
    await client.callTool({ name: "helper_search", arguments: { question: "q" } });
    const files = await readdir(join(spend, "spend"));
    const day = JSON.parse(await readFile(join(spend, "spend", files.find((f) => f.endsWith(".json"))!), "utf8"));
    expect(day.cash_usd).toBeCloseTo((1000 * 1.4) / 1e6 + (100 * 4.4) / 1e6, 8);
  });

  it("helper: a day ledger that can't be written is said in the call's log entry and on stderr", async () => {
    usage = { prompt_tokens: 1000, completion_tokens: 100 };
    // a file where the spend folder should be: the ledger can't be made
    const spend = join(runDir, "blocked");
    await writeFile(spend, "not a folder");
    const errs: string[] = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((c) => (errs.push(String(c)), true));
    try {
      await connect({ endpoint: `http://0.0.0.0:${(server.address() as AddressInfo).port}/v1`, model: "glm-5.3", spend_dir: spend });
      const r = await client.callTool({ name: "helper_search", arguments: { question: "q" } });
      expect(r.isError).toBeFalsy();
    } finally {
      spy.mockRestore();
    }
    const entry = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n")[0]!);
    expect(entry.note).toMatch(/; could not add this call to today's spend: /);
    expect(errs.join("")).toMatch(/^pairloop-helper: could not add this call to today's spend: /);
  });
});
