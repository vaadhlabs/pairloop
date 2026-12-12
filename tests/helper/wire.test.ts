import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema } from "../../src/config/schema.js";
import { HELPER_RULE, withHelper } from "../../src/helper/wire.js";
import type { StepContext } from "../../src/steps/plan.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

const helper = { endpoint: "http://localhost:11434/v1", model: "qwen" };
function ctx(roles: Record<string, unknown>): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: configSchema.parse({ version: 1, roles: { planner: { agent: "claude-code" }, implementer: { agent: "claude-code" }, reviewer: { agent: "claude-code" }, ...roles } }),
    status: { prompt: "p" } as StepContext["status"],
    agents: { planner: null, implementer: null, reviewer: null, escalation: null },
    log: () => {},
  };
}

describe("withHelper", () => {
  it("hands over the config path and rule, and removes the mcp file afterwards", async () => {
    let seen: { mcpConfigPath?: string; ruleSuffix: string } | undefined;
    let onDisk = "";
    await withHelper(ctx({ reviewer: { agent: "claude-code", helper } }), "reviewer", "review", async (h) => {
      seen = h;
      onDisk = await readFile(h.mcpConfigPath!, "utf8");
    });
    expect(seen).toEqual({ mcpConfigPath: join(runDir, "mcp-review.json"), ruleSuffix: `\n\n${HELPER_RULE}` });
    expect(onDisk).toContain("pairloop-helper");
    expect(JSON.parse(await readFile(join(runDir, "helper.json"), "utf8")).step).toBe("review");
    await expect(readFile(join(runDir, "mcp-review.json"), "utf8")).rejects.toThrow();
  });

  it("removes the mcp file and passes the error on when the step throws", async () => {
    await expect(
      withHelper(ctx({ planner: { agent: "claude-code", helper } }), "planner", "plan", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    await expect(readFile(join(runDir, "mcp-plan.json"), "utf8")).rejects.toThrow();
  });

  it("with no helper, or a tool that can't take one, runs the step with nothing added", async () => {
    const none = await withHelper(ctx({}), "reviewer", "review", async (h) => h);
    expect(none).toEqual({ ruleSuffix: "" });
    const cursor = await withHelper(ctx({ planner: { agent: "cursor-agent", helper } }), "planner", "plan", async (h) => h);
    expect(cursor).toEqual({ ruleSuffix: "" });
    await expect(readFile(join(runDir, "helper.json"), "utf8")).rejects.toThrow();
  });
});
