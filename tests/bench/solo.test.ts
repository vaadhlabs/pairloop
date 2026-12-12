import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import type { Agent } from "../../src/agents/types.js";
import { runSolo } from "../../src/bench/solo.js";

const CFG = ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }", "  reviewer: { agent: claude-code }", "  escalation: none", ""].join("\n");
const never = (name: string): Agent => ({
  name,
  run: async () => {
    throw new Error(`${name} must not run in a solo arm`);
  },
});

let tree: string;
beforeEach(async () => {
  tree = await mkdtemp(join(tmpdir(), "solo-"));
  await mkdir(join(tree, ".pairloop"), { recursive: true });
  await writeFile(join(tree, ".pairloop", "config.yaml"), CFG);
});
afterEach(async () => {
  await rm(tree, { recursive: true, force: true });
});

describe("runSolo", () => {
  it("runs only the implementer, once, and logs its cost", async () => {
    const r = await runSolo(tree, "write sum.js", {
      agents: { planner: never("planner"), reviewer: never("reviewer"), escalation: never("escalation"), implementer: new FakeAgent([{ write: { "sum.js": "x" }, costUsd: 0.25 }]) },
    });
    expect(r.exitCode).toBe(0);
    expect(await readFile(join(tree, "sum.js"), "utf8")).toBe("x");
    expect(r.runDir).toMatch(/\.pairloop\/runs\/solo-[\w-]+$/);
    const lines = (await readFile(join(r.runDir, "log.jsonl"), "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "implementer", step: "build", exit: 0 });
    expect(JSON.stringify(lines[0])).toContain("0.25");
    const prompt = await readFile(join(r.runDir, "build-prompt.md"), "utf8");
    expect(prompt).toContain("You are the implementer. Make this change in the project.\n\n## Task\n\nwrite sum.js");
  });

  it("fails with the agent's error when the implementer fails", async () => {
    const r = await runSolo(tree, "x", { agents: { implementer: new FakeAgent([{ exitCode: 2 }]) } });
    expect(r.exitCode).toBe(1);
    expect(r.error).toBeTruthy();
  });

  it("loads the project's rules for the implementer", async () => {
    await mkdir(join(tree, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(tree, ".pairloop", "rules", "shared.md"), "Always use tabs.\n");
    let seen = "";
    const spy: Agent = { name: "spy", run: async (t) => { seen = t.systemText ?? ""; return { ok: true, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 1 }; } };
    await runSolo(tree, "x", { agents: { implementer: spy } });
    expect(seen).toContain("Always use tabs.");
  });
});
