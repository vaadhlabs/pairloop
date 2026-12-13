import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CommandAgent } from "../../src/agents/command.js";
import { parseClaudeLimit, parseCursorLimit } from "../../src/agents/limit.js";
import { PRESETS } from "../../src/agents/presets.js";
import type { AgentTask } from "../../src/agents/types.js";

// 4pm local on Dec 12, 2025
const now = new Date(2025, 11, 12, 16, 0, 0);

describe("usage limit messages", () => {
  it("claude's limit message with an epoch gives a reset time", () => {
    expect(parseClaudeLimit("Claude AI usage limit reached|1765555200", now)).toEqual({ message: expect.any(String), resetsAt: "2025-12-12T16:00:00.000Z" });
    expect(parseClaudeLimit("Claude AI usage limit reached|1765555200", now)?.message).toBe("Claude AI usage limit reached");
  });

  it("a clock time resets at its next occurrence", () => {
    expect(parseClaudeLimit("You've hit your limit · resets 3pm", now)).toEqual({
      message: "You've hit your limit · resets 3pm",
      resetsAt: new Date(2025, 11, 13, 15, 0, 0).toISOString(),
    });
    // later today stays today; minutes and a timezone in brackets are read too
    expect(parseClaudeLimit("5-hour limit reached ∙ resets at 6:30pm (Europe/London)", now)?.resetsAt).toBe(new Date(2025, 11, 12, 18, 30).toISOString());
    expect(parseCursorLimit("You've hit your usage limit. Resets at 17:15", now)?.resetsAt).toBe(new Date(2025, 11, 12, 17, 15).toISOString());
  });

  it("a limit without a reset time has none", () => {
    expect(parseClaudeLimit("You're out of extra usage", now)).toEqual({ message: "You're out of extra usage" });
    expect(parseCursorLimit("You are out of fast requests", now)).toEqual({ message: "You are out of fast requests" });
    expect(parseCursorLimit("Error: quota exceeded for this plan", now)).toEqual({ message: "Error: quota exceeded for this plan" });
  });

  it("a 429 is not a usage limit", () => {
    expect(parseClaudeLimit("API Error: 429 rate_limit_error", now)).toBeNull();
    expect(parseClaudeLimit("Rate limit reached for requests", now)).toBeNull();
    expect(parseClaudeLimit('API Error: 529 {"type":"overloaded_error"} usage limit reached', now)).toBeNull();
    expect(parseCursorLimit("429 Too Many Requests: usage limit", now)).toBeNull();
    expect(parseCursorLimit("The model is overloaded", now)).toBeNull();
  });

  it("other failures are not usage limits", () => {
    expect(parseClaudeLimit("Not logged in · Please run /login", now)).toBeNull();
    expect(parseCursorLimit("Not logged in", now)).toBeNull();
    expect(parseClaudeLimit("", now)).toBeNull();
  });
});

describe("usage limits from the tools", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function call(preset: "claude-code" | "cursor-agent", script: string) {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-limit-"));
    dirs.push(dir);
    await writeFile(join(dir, "prompt.md"), "do the thing");
    await writeFile(join(dir, "tool.mjs"), script);
    const task: AgentTask = { role: "implementer", mode: "edit", cwd: dir, runDir: dir, promptFile: join(dir, "prompt.md"), systemText: "", timeoutMs: 30_000 };
    return new CommandAgent(preset, PRESETS[preset]!, { agent: preset, timeout_s: 60 }, [process.execPath, join(dir, "tool.mjs")]).run(task);
  }

  it("claude's is_error result that names a limit comes back as one", async () => {
    const r = await call("claude-code", `process.stdout.write(JSON.stringify({type:"result",is_error:true,result:"Claude AI usage limit reached|1765555200"}));process.exit(1);`);
    expect(r.ok).toBe(false);
    expect(r.limit).toEqual({ message: "Claude AI usage limit reached", resetsAt: "2025-12-12T16:00:00.000Z" });
  });

  it("claude's limit on stderr with exit 1 comes back as one", async () => {
    const r = await call("claude-code", `process.stderr.write("You've hit your limit · resets 3pm\\n");process.exit(1);`);
    expect(r.ok).toBe(false);
    expect(r.limit?.message).toBe("You've hit your limit · resets 3pm");
    expect(r.limit?.resetsAt).toBeDefined();
  });

  it("cursor-agent's is_error result that names a limit comes back as one", async () => {
    const r = await call("cursor-agent", `process.stdout.write(JSON.stringify({type:"result",is_error:true,result:"You've hit your usage limit"}));process.exit(1);`);
    expect(r.limit).toEqual({ message: "You've hit your usage limit" });
  });

  it("an answer that only talks about limits is not one", async () => {
    const r = await call("claude-code", `process.stdout.write(JSON.stringify({type:"result",is_error:false,result:"The code prints 'usage limit reached' when the plan runs out"}));process.stderr.write("usage limit reached\\n");`);
    expect(r.ok).toBe(true);
    expect(r.limit).toBeUndefined();
  });
});
