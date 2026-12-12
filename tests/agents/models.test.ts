import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listModels, modelCacheFile, modelMismatch } from "../../src/agents/models.js";
import { parseDashList } from "../../src/agents/presets.js";

/** `cursor-agent --list-models` as it prints, checked on a machine. */
const CURSOR_LIST = "Available models\n\nauto - Auto (default)\ngpt-5.3-codex - Codex 5.3\ncomposer-2.5 - Composer 2.5\n";
const KEY = "sk-test-0123456789abcdef";

let dir: string;
let cacheFile: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pairloop-models-"));
  cacheFile = join(dir, "cache", "models.json");
  // the fake tools need sh and cat; no real cursor-agent lives in these two folders
  vi.stubEnv("PATH", [dir, "/usr/bin", "/bin"].join(":"));
  vi.stubEnv("PAIRLOOP_TEST_KEY", KEY);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

/** A cursor-agent on PATH that prints `out` and counts its calls in a file. */
async function fakeCursor(out: string, code = 0): Promise<string> {
  const calls = join(dir, "calls");
  const f = join(dir, "cursor-agent");
  await writeFile(join(dir, "out.txt"), out);
  await writeFile(f, `#!/bin/sh\necho "$@" >> '${calls}'\ncat '${join(dir, "out.txt")}'\nexit ${code}\n`);
  await chmod(f, 0o755);
  return calls;
}
const callCount = async (calls: string) => (await readFile(calls, "utf8").catch(() => "")).split("\n").filter(Boolean).length;

/** A /models server on 127.0.0.1 that records the headers it got. */
async function stubServer(reply: (path: string) => { status: number; body: unknown }): Promise<{ url: string; seen: { path: string; headers: IncomingHttpHeaders }[]; server: Server }> {
  const seen: { path: string; headers: IncomingHttpHeaders }[] = [];
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? "", headers: req.headers });
    const r = reply(req.url ?? "");
    res.writeHead(r.status, { "content-type": "application/json" });
    res.end(typeof r.body === "string" ? r.body : JSON.stringify(r.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, seen, server };
}
const close = (s: Server) => new Promise<void>((r) => s.close(() => r()));

describe("model catalog", () => {
  it("models: cursor-agent's list output is read as id and label, header and blank line skipped", () => {
    expect(parseDashList(CURSOR_LIST)).toEqual([
      { id: "auto", label: "Auto (default)" },
      { id: "gpt-5.3-codex", label: "Codex 5.3" },
      { id: "composer-2.5", label: "Composer 2.5" },
    ]);
  });

  it("models: claude-code has a built-in list; codex has none known; your own command has none", async () => {
    expect(await listModels({ agent: "claude-code" }, { cacheFile })).toEqual({
      source: "builtin",
      models: [
        { id: "opus", label: "Opus (latest)" },
        { id: "sonnet", label: "Sonnet (latest)" },
        { id: "haiku", label: "Haiku (latest)" },
      ],
    });
    expect(await listModels({ agent: "codex" }, { cacheFile })).toEqual({ models: [], source: "none", note: "there is no known way to list codex's models" });
    expect((await listModels({ agent: "mine" }, { cacheFile, custom: ["mine"] })).note).toBe("mine is your own command, so its models can't be listed");
  });

  it("models: cursor-agent's list comes from --list-models, is cached, and refresh asks again", async () => {
    const calls = await fakeCursor(CURSOR_LIST);
    const first = await listModels({ agent: "cursor-agent" }, { cacheFile });
    expect(first.source).toBe("tool");
    expect(first.models.map((m) => m.id)).toEqual(["auto", "gpt-5.3-codex", "composer-2.5"]);
    expect(await readFile(calls, "utf8")).toBe("--list-models\n");
    // a hit: the tool isn't run again, even when its answer would differ
    await writeFile(join(dir, "out.txt"), "Available models\n\nauto - Auto (default)\n");
    expect((await listModels({ agent: "cursor-agent" }, { cacheFile })).models).toHaveLength(3);
    expect(await callCount(calls)).toBe(1);
    // refresh runs it again and stores the new list
    expect((await listModels({ agent: "cursor-agent" }, { cacheFile, refresh: true })).models).toHaveLength(1);
    expect(await callCount(calls)).toBe(2);
    expect((await listModels({ agent: "cursor-agent" }, { cacheFile })).models).toHaveLength(1);
    expect(await callCount(calls)).toBe(2);
  });

  it("models: a cache entry older than 24 hours is a miss", async () => {
    const calls = await fakeCursor(CURSOR_LIST);
    await listModels({ agent: "cursor-agent" }, { cacheFile });
    const cache = JSON.parse(await readFile(cacheFile, "utf8"));
    cache["tool:cursor-agent"].at = Date.now() - 25 * 60 * 60 * 1000;
    await writeFile(cacheFile, JSON.stringify(cache));
    await listModels({ agent: "cursor-agent" }, { cacheFile });
    expect(await callCount(calls)).toBe(2);
  });

  it("models: a failed or missing tool says why in plain words, and nothing is cached", async () => {
    expect(await listModels({ agent: "cursor-agent" }, { cacheFile })).toEqual({ models: [], source: "none", note: "couldn't list cursor-agent's models: cursor-agent isn't on PATH" });
    await fakeCursor("Error: not logged in", 1);
    expect((await listModels({ agent: "cursor-agent" }, { cacheFile })).note).toBe(
      "couldn't list cursor-agent's models: `cursor-agent --list-models` exited with code 1: Error: not logged in",
    );
    await fakeCursor("nothing useful\n");
    expect((await listModels({ agent: "cursor-agent" }, { cacheFile })).note).toBe("couldn't list cursor-agent's models: `cursor-agent --list-models` listed no models");
    await expect(readFile(cacheFile, "utf8")).rejects.toThrow();
  });

  it("models: an OpenAI-style endpoint is asked GET /models with a Bearer key; ids are the labels", async () => {
    const s = await stubServer(() => ({ status: 200, body: { object: "list", data: [{ id: "qwen3-coder" }, { id: "gpt-oss-20b" }, { id: 7 }] } }));
    try {
      const r = await listModels({ endpoint: s.url, api_key_env: "PAIRLOOP_TEST_KEY" }, { cacheFile });
      expect(r).toEqual({ source: "endpoint", models: [{ id: "qwen3-coder", label: "qwen3-coder" }, { id: "gpt-oss-20b", label: "gpt-oss-20b" }] });
      expect(s.seen[0]!.path).toBe("/v1/models");
      expect(s.seen[0]!.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(await readFile(cacheFile, "utf8")).not.toContain(KEY);
    } finally {
      await close(s.server);
    }
  });

  it("models: an Anthropic endpoint gets x-api-key and anthropic-version, and display_name is the label", async () => {
    const s = await stubServer(() => ({
      status: 200,
      body: { data: [{ type: "model", id: "claude-sonnet-4-5", display_name: "Claude Sonnet 4.5" }, { type: "model", id: "claude-haiku-4-5", display_name: "Claude Haiku 4.5" }], has_more: false },
    }));
    try {
      const r = await listModels({ endpoint: s.url, api: "anthropic", api_key_env: "PAIRLOOP_TEST_KEY" }, { cacheFile });
      expect(r.models).toEqual([{ id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" }, { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }]);
      expect(s.seen[0]!.path).toBe("/v1/models?limit=1000");
      expect(s.seen[0]!.headers["x-api-key"]).toBe(KEY);
      expect(s.seen[0]!.headers["anthropic-version"]).toBe("2023-06-01");
      expect(s.seen[0]!.headers.authorization).toBeUndefined();
    } finally {
      await close(s.server);
    }
  });

  it("models: an endpoint error that echoes the key or the password never shows it", async () => {
    const s = await stubServer(() => ({ status: 401, body: `{"error":"bad key ${KEY} for user hunter2-secret"}` }));
    try {
      const withPass = s.url.replace("http://", "http://me:hunter2-secret@");
      const r = await listModels({ endpoint: withPass, api: "anthropic", api_key_env: "PAIRLOOP_TEST_KEY" }, { cacheFile });
      expect(r.source).toBe("none");
      expect(r.note).toMatch(/^couldn't list the models at http:\/\/\*\*\*@127\.0\.0\.1:\d+\/v1: HTTP 401: /);
      expect(r.note).not.toContain(KEY);
      expect(r.note).not.toContain("hunter2-secret");
      expect(s.seen[0]!.headers.authorization).toMatch(/^Basic /);
    } finally {
      await close(s.server);
    }
    const gone = await listModels({ endpoint: s.url }, { cacheFile, refresh: true });
    expect(gone.note).toMatch(/^couldn't list the models at http:\/\/127\.0\.0\.1:\d+\/v1: no answer \(connection refused\)$/);
  });

  it("models: endpoint lists are cached per address and key variable", async () => {
    const s = await stubServer(() => ({ status: 200, body: { data: [{ id: "m1" }] } }));
    try {
      await listModels({ endpoint: s.url }, { cacheFile });
      await listModels({ endpoint: `${s.url}/` }, { cacheFile });
      expect(s.seen).toHaveLength(1);
      await listModels({ endpoint: s.url, api_key_env: "PAIRLOOP_TEST_KEY" }, { cacheFile });
      expect(s.seen).toHaveLength(2);
      await listModels({ endpoint: s.url }, { cacheFile, refresh: true });
      expect(s.seen).toHaveLength(3);
    } finally {
      await close(s.server);
    }
  });

  it("models: four roles asking one tool at once start one listing", async () => {
    const calls = await fakeCursor(CURSOR_LIST);
    const all = await Promise.all([1, 2, 3, 4].map(() => listModels({ agent: "cursor-agent" }, { cacheFile, refresh: true })));
    expect(await callCount(calls)).toBe(1);
    for (const r of all) expect(r.models.map((m) => m.id)).toEqual(["auto", "gpt-5.3-codex", "composer-2.5"]);
  });

  it("models: listings that finish together each keep their entry in the cache", async () => {
    const s = await stubServer(() => ({ status: 200, body: { data: [{ id: "m1" }] } }));
    try {
      const envs = ["A", "B", "C", "D", "E", "F"];
      for (const e of envs) vi.stubEnv(`PAIRLOOP_K_${e}`, "k");
      await Promise.all(envs.map((e) => listModels({ endpoint: s.url, api_key_env: `PAIRLOOP_K_${e}` }, { cacheFile })));
      expect(s.seen).toHaveLength(envs.length);
      const cache = JSON.parse(await readFile(cacheFile, "utf8")) as Record<string, unknown>;
      expect(Object.keys(cache).sort()).toEqual(envs.map((e) => `endpoint:openai:${s.url}:PAIRLOOP_K_${e}`));
    } finally {
      await close(s.server);
    }
  });

  it("models: an answer over 2 MB is cut off and said so, and nothing is cached", async () => {
    const big = JSON.stringify({ data: [{ id: "m1", pad: "x".repeat(3 * 1024 * 1024) }] });
    const s = await stubServer(() => ({ status: 200, body: big }));
    try {
      const r = await listModels({ endpoint: s.url }, { cacheFile });
      expect(r).toEqual({ models: [], source: "none", note: `couldn't list the models at ${s.url}: the answer is over 2 MB` });
      await expect(readFile(cacheFile, "utf8")).rejects.toThrow();
    } finally {
      await close(s.server);
    }
  });

  it("models: the cache lives in XDG_CACHE_HOME when set", () => {
    vi.stubEnv("XDG_CACHE_HOME", "/tmp/xdg-here");
    expect(modelCacheFile()).toBe(join("/tmp/xdg-here", "pairloop", "models.json"));
  });

  it("models: doctor's mismatch line names the role, the model and where the list came from", () => {
    const list = { models: [{ id: "auto", label: "Auto" }], source: "tool" as const };
    expect(modelMismatch("planner", { agent: "cursor-agent", model: "autx" }, list)).toBe(`roles.planner.model "autx" isn't one of cursor-agent's models; see pairloop models planner`);
    expect(modelMismatch("planner", { agent: "cursor-agent", model: "auto" }, list)).toBeNull();
    expect(modelMismatch("planner", { agent: "cursor-agent" }, list)).toBeNull();
    // a built-in list is a few aliases: claude-code takes claude-sonnet-4-5 as well as sonnet
    const builtin = { models: [{ id: "opus", label: "Opus (latest)" }], source: "builtin" as const };
    expect(modelMismatch("planner", { agent: "claude-code", model: "claude-sonnet-4-5" }, builtin)).toBeNull();
    expect(modelMismatch("planner", { agent: "cursor-agent", model: "x" }, { models: [], source: "none", note: "n" })).toBeNull();
  });
});
