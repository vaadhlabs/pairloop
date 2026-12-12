import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelsCommand } from "../../src/commands/models.js";
import { makeRepo } from "../helpers/repo.js";
import { writeConfig } from "./helpers.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let cache: string;
let server: Server;
let endpoint: string;
let asked: number;
beforeEach(async () => {
  repo = await makeRepo();
  cache = await mkdtemp(join(tmpdir(), "pairloop-models-cache-"));
  vi.stubEnv("XDG_CACHE_HOME", cache);
  asked = 0;
  server = createServer((_req, res) => {
    asked++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ data: [{ id: "qwen3-coder" }, { id: "gpt-oss-20b" }] }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  await writeConfig(repo.root);
  const file = join(repo.root, ".pairloop", "config.yaml");
  await writeFile(
    file,
    (await readFile(file, "utf8"))
      .replace("planner: { agent: claude-code }", "planner: { agent: claude-code, model: sonnet }")
      .replace("reviewer: { agent: claude-code }", `reviewer: { endpoint: "${endpoint}", model: my-finetune }`),
  );
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await new Promise<void>((r) => server.close(() => r()));
  await repo.cleanup();
  await rm(cache, { recursive: true, force: true });
});

const printed = async (role?: string, opts: { refresh?: boolean } = {}) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const code = await modelsCommand(repo.root, role, opts);
  const lines = log.mock.calls.map((c) => c.map(String).join(" "));
  log.mockRestore();
  return { code, lines };
};

describe("pairloop models", () => {
  it("models: every role, its tool or endpoint, its models as id  label, the configured one marked", async () => {
    const { code, lines } = await printed();
    expect(code).toBe(0);
    expect(lines).toEqual([
      "planner: claude-code, model sonnet",
      "  opus  Opus (latest)",
      "* sonnet  Sonnet (latest)",
      "  haiku  Haiku (latest)",
      "",
      "implementer: codex, the tool's default model",
      "  there is no known way to list codex's models",
      "",
      `reviewer: ${endpoint}, model my-finetune`,
      "  qwen3-coder",
      "  gpt-oss-20b",
      "* my-finetune  (not in the list)",
      "",
      "escalation: none",
    ]);
  });

  it("models: one role, from the cache unless --refresh", async () => {
    expect((await printed("reviewer")).lines[0]).toBe(`reviewer: ${endpoint}, model my-finetune`);
    expect(asked).toBe(1);
    await printed("reviewer");
    expect(asked).toBe(1);
    await printed("reviewer", { refresh: true });
    expect(asked).toBe(2);
  });

  it("models: an unknown role is refused, and the built binary takes the command", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await modelsCommand(repo.root, "tester")).toBe(1);
    expect(err.mock.calls.flat().join("\n")).toContain("no role named tester; the roles are planner, implementer, reviewer, escalation");
    const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
    const res = await execa("node", [cli, "models", "planner"], { cwd: repo.root, reject: false, env: { XDG_CACHE_HOME: cache } });
    expect(res.exitCode, res.stderr).toBe(0);
    expect(res.stdout.split("\n")).toContain("* sonnet  Sonnet (latest)");
  });
});
