import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detectAgents, detectEndpoints, envEndpoints, hideUserinfo, parseListeners, probeEndpoint, splitUserinfo, suggestConfig } from "../../src/detect/detect.js";
import { configSchema } from "../../src/config/schema.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

async function fakePath(bins: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "pairloop-path-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  for (const b of bins) {
    const f = join(dir, process.platform === "win32" ? `${b}.cmd` : b);
    await writeFile(f, "#!/bin/sh\n");
    await chmod(f, 0o755);
  }
  return dir;
}

function stub(body: unknown, status = 200): Promise<{ port: number }> {
  return new Promise((resolve) => {
    const server: Server = createServer((req, res) => {
      res.statusCode = req.url === "/v1/models" ? status : 404;
      res.end(JSON.stringify(body));
    });
    server.listen(0, "127.0.0.1", () => {
      cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
      resolve({ port: (server.address() as { port: number }).port });
    });
  });
}

describe("detect", () => {
  it("detect: agy is found on PATH", async () => {
    const dir = await fakePath(["agy"]);
    expect(await detectAgents(dir)).toEqual(["agy"]);
  });

  it("detect: finds fixture bins on a fake PATH", async () => {
    const dir = await fakePath(["claude", "aider", "unrelated"]);
    expect(await detectAgents(dir)).toEqual(["claude-code", "aider"]);
    expect(await detectAgents("")).toEqual([]);
  });

  it("detect: endpoint stub on random port found with its models", async () => {
    const { port } = await stub({ data: [{ id: "qwen" }, { id: "llama" }] });
    expect(await detectEndpoints([port])).toEqual([{ url: `http://127.0.0.1:${port}/v1`, models: ["qwen", "llama"] }]);
  });

  it("detect: closed port ignored within timeout", async () => {
    const { port } = await stub({ data: [] });
    const closed = await new Promise<number>((resolve) => {
      const s = createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as { port: number }).port;
        s.close(() => resolve(p));
      });
    });
    const t = Date.now();
    const found = await detectEndpoints([closed, port], 500);
    expect(Date.now() - t).toBeLessThan(2000);
    expect(found.map((e) => e.url)).toEqual([`http://127.0.0.1:${port}/v1`]);
  });

  it("detect: a server whose /v1/models has no data list is not an endpoint", async () => {
    const { port } = await stub({ status: "ok" });
    expect(await detectEndpoints([port])).toEqual([]);
  });
});

describe("finding servers on any port", () => {
  it("detect: lsof output gives local listeners and skips ones bound to another address", () => {
    const text = ["p123", "f4", "n127.0.0.1:47823", "p9", "f5", "n*:7000", "n[::1]:27017", "n192.168.1.5:9000", "n0.0.0.0:5173"].join("\n");
    expect(parseListeners(text, "lsof")).toEqual([
      { host: "127.0.0.1", port: 47823 },
      { host: "127.0.0.1", port: 7000 },
      { host: "[::1]", port: 27017 },
      { host: "127.0.0.1", port: 5173 },
    ]);
  });

  it("detect: ss and netstat output give the same listeners", () => {
    const ss = "LISTEN 0 4096 127.0.0.1:47823 0.0.0.0:*\nLISTEN 0 128 [::]:8001 [::]:*\nLISTEN 0 128 10.0.0.2:22 0.0.0.0:*";
    expect(parseListeners(ss, "ss")).toEqual([{ host: "127.0.0.1", port: 47823 }, { host: "127.0.0.1", port: 8001 }]);
    const netstat = "  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    127.0.0.1:47823        0.0.0.0:0              LISTENING       4242\r\n  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       900\r\n  TCP    127.0.0.1:50000        127.0.0.1:50001        ESTABLISHED     77";
    expect(parseListeners(netstat, "netstat")).toEqual([{ host: "127.0.0.1", port: 47823 }, { host: "127.0.0.1", port: 135 }]);
  });

  it("detect: a server on an unusual port is found by looking at what listens", async () => {
    const { port } = await stub({ data: [{ id: "qwen3.8-27b" }] });
    const found = await detectEndpoints({ ports: [], env: {}, listeners: async () => [{ host: "127.0.0.1", port }] });
    expect(found).toEqual([{ url: `http://127.0.0.1:${port}/v1`, models: ["qwen3.8-27b"] }]);
  });

  it("detect: an explicit endpoint comes first and a /v1 is added when missing", async () => {
    const a = await stub({ data: [{ id: "a" }] });
    const b = await stub({ data: [{ id: "b" }] });
    const found = await detectEndpoints({ urls: [`http://127.0.0.1:${b.port}`], ports: [a.port], env: {}, listeners: async () => [{ host: "127.0.0.1", port: a.port }] });
    expect(found.map((e) => e.url)).toEqual([`http://127.0.0.1:${b.port}/v1`, `http://127.0.0.1:${a.port}/v1`]);
  });

  it("detect: OPENAI_BASE_URL and OLLAMA_HOST count only when they point at this machine", () => {
    expect(envEndpoints({ OPENAI_BASE_URL: "http://localhost:9999/v1", OLLAMA_HOST: "127.0.0.1:11500" })).toEqual(["http://localhost:9999/v1", "http://127.0.0.1:11500/v1"]);
    expect(envEndpoints({ OPENAI_BASE_URL: "https://api.openai.com/v1", OLLAMA_HOST: "0.0.0.0" })).toEqual(["http://127.0.0.1:11434/v1"]);
  });

  it("detect: a listener lookup that fails or a port that isn't HTTP finds nothing and never throws", async () => {
    const found = await detectEndpoints({ ports: [], env: {}, listeners: async () => { throw new Error("no lsof"); } });
    expect(found).toEqual([]);
    expect(await probeEndpoint("http://127.0.0.1:1/v1", 300)).toBeNull();
  });
});

describe("suggest", () => {
  const ep = { url: "http://127.0.0.1:11434/v1", models: ["qwen"] };

  it("suggest: claude-code preferred as reviewer", () => {
    const c = suggestConfig(["gemini", "codex", "claude-code"], []);
    expect(c.roles.reviewer).toMatchObject({ agent: "claude-code" });
    expect(c.roles.planner).toMatchObject({ agent: "claude-code" });
    expect(c.roles.escalation).toMatchObject({ agent: "codex" });
  });

  it("suggest: read-only roles skip agents that can't run read-only", () => {
    const c = suggestConfig(["gemini", "grok"], []);
    expect(c.roles.planner).toMatchObject({ agent: "claude-code" });
    const c2 = suggestConfig(["gemini"], [ep]);
    expect(c2.roles.planner).toMatchObject({ endpoint: ep.url, model: "qwen" });
    expect(c2.roles.planner.agent).toBeUndefined();
  });

  it("suggest: local endpoint becomes implementer via aider", () => {
    const c = suggestConfig(["claude-code", "aider"], [ep]);
    expect(c.roles.implementer).toMatchObject({ agent: "aider", endpoint: ep.url });
    expect(c.roles.reviewer).toMatchObject({ agent: "claude-code" });
    const alone = suggestConfig(["claude-code", "opencode"], [ep]);
    expect(alone.roles.implementer).toMatchObject({ endpoint: ep.url, model: "qwen" });
    expect(alone.roles.implementer.agent).toBeUndefined();
  });

  it("suggest: nothing found gives single-agent fallback and escalation none", () => {
    const c = suggestConfig([], []);
    expect(c.roles.planner.agent).toBe("claude-code");
    expect(c.roles.implementer.agent).toBe("claude-code");
    expect(c.roles.escalation).toBe("none");
  });

  it("suggest: every combination passes config validation", () => {
    const names = ["claude-code", "codex", "cursor-agent", "grok", "gemini", "agy", "aider", "opencode"];
    for (let mask = 0; mask < 1 << names.length; mask++) {
      const agents = names.filter((_, i) => mask & (1 << i));
      for (const eps of [[], [ep], [{ url: ep.url, models: [] }]]) {
        const c = suggestConfig(agents, eps);
        expect(() => configSchema.parse(c), JSON.stringify({ agents, eps })).not.toThrow();
      }
    }
  });

  it("detect: a raw @ in the password splits userinfo at the last @ before the host", () => {
    const url = "http://alice:p@ss-word@llm.internal:8080/v1";
    const { clean, basic, secrets } = splitUserinfo(url);
    expect(clean).toBe("http://llm.internal:8080/v1");
    expect(new URL(clean).hostname).toBe("llm.internal");
    expect(basic).toBe(`Basic ${Buffer.from("alice:p@ss-word").toString("base64")}`);
    expect(secrets).toContain("p@ss-word");
    expect(hideUserinfo(url)).toBe("http://***@llm.internal:8080/v1");
    // an @ after the path is not userinfo
    expect(splitUserinfo("http://llm.internal/v1/@x").clean).toBe("http://llm.internal/v1/@x");
    expect(hideUserinfo("http://llm.internal/v1?u=a@b")).toBe("http://llm.internal/v1?u=a@b");
  });
});
