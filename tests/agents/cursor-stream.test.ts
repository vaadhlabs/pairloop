import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandAgent } from "../../src/agents/command.js";
import { cursorStreamLine, shownCommand } from "../../src/agents/cursor-stream.js";
import { PRESETS } from "../../src/agents/presets.js";
import { runProcess } from "../../src/agents/process.js";
import type { AgentTask } from "../../src/agents/types.js";

const fixture = fileURLToPath(new URL("../fixtures/cursor-stream.jsonl", import.meta.url));
const bin = [process.execPath, fileURLToPath(new URL("../fixtures/bin/cursor-stream-agent.mjs", import.meta.url))];
const dirs: string[] = [];
afterEach(async () => {
  delete process.env.CURSOR_STREAM_BIG;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("cursor-agent stream-json", () => {
  it("cursor stream: a recorded session reads as what the agent did, and only the result line is kept", async () => {
    const lines = (await readFile(fixture, "utf8")).split("\n").filter(Boolean);
    const read = lines.map((l) => cursorStreamLine(l, "/w"));
    const said = read.map((r) => r.activity).filter((a): a is string => !!a).filter((a, i, all) => a !== all[i - 1]);
    expect(said).toEqual([
      "thinking", "reading math.mjs", "thinking", "editing math.mjs", "thinking", "writing its answer", "thinking", "writing its answer",
      "running ls", "searching for subtract", "listing *", "thinking", "writing its answer",
    ]);
    const kept = lines.filter((_, i) => read[i]!.keep);
    expect(kept).toHaveLength(1);
    expect(JSON.parse(kept[0]!)).toMatchObject({ type: "result", is_error: false, result: "`math.mjs` now exports `subtract`, which returns `a - b`." });
  });

  it("cursor stream: text that isn't a JSON object is kept, so an error the tool prints still reaches the run", () => {
    expect(cursorStreamLine("Error: not logged in", "/w")).toEqual({ keep: true });
    expect(cursorStreamLine("[1,2]", "/w")).toEqual({ keep: true });
    expect(cursorStreamLine("", "/w")).toEqual({ keep: false });
    expect(cursorStreamLine(JSON.stringify({ is_error: true, result: "boom" }), "/w").keep).toBe(true);
    expect(cursorStreamLine(JSON.stringify({ type: "tool_call", subtype: "completed", tool_call: { readToolCall: { args: { path: "/w/a" } } } }), "/w")).toEqual({ keep: false });
    expect(cursorStreamLine(JSON.stringify({ type: "tool_call", subtype: "started", tool_call: { webSearchToolCall: { args: {} } } }), "/w").activity).toBe("using webSearch");
    expect(cursorStreamLine(JSON.stringify({ type: "tool_call", subtype: "started", tool_call: { readToolCall: { args: { path: "/elsewhere/b.ts" } } } }), "/w").activity).toBe("reading /elsewhere/b.ts");
  });

  it("cursor stream: a shell command shows its first words, never a value after = or a long token", () => {
    expect(shownCommand("aws ce get-cost-and-usage --time-period Start=2026-12-01,End=2026-12-14 --granularity DAILY")).toBe("aws ce get-cost-and-usage --time-period");
    expect(shownCommand("AWS_SECRET_ACCESS_KEY=abc123 aws sts get-caller-identity")).toBe("AWS_SECRET_ACCESS_KEY=… aws sts get-caller-identity");
    expect(shownCommand("curl -H sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 https://x")).toBe("curl -H … https://x");
    expect(shownCommand("")).toBe("a command");
  });

  it("process: a stdout line filter drops lines as they come, and dropped lines don't count toward the capture cap", async () => {
    const code = "for (let i = 0; i < 50; i++) console.log('drop ' + 'x'.repeat(100)); console.log('keep me')";
    const seen: string[] = [];
    const r = await runProcess([process.execPath, "-e", code], { cwd: tmpdir(), timeoutMs: 10_000, maxBuffer: 1000, stdoutLine: (l) => (seen.push(l), !l.startsWith("drop")) });
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe("keep me");
    expect(seen).toHaveLength(51);
  });

  it("cursor-agent: the agent passes stream-json, reports each step it streams, and answers from the result line even after 12 MB of stream", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-cstream-"));
    dirs.push(dir);
    const promptFile = join(dir, "prompt.md");
    await writeFile(promptFile, "add subtract");
    const said: string[] = [];
    const task: AgentTask = { role: "implementer", mode: "edit", cwd: dir, runDir: dir, promptFile, outputFile: join(dir, "out.md"), systemText: "", timeoutMs: 60_000, onActivity: (w) => said.push(w) };
    const agent = new CommandAgent("cursor-agent", PRESETS["cursor-agent"]!, { agent: "cursor-agent", timeout_s: 60 }, bin);
    expect(PRESETS["cursor-agent"]!.argv(task, { agent: "cursor-agent", timeout_s: 60 }, "P")).toEqual(expect.arrayContaining(["--output-format", "stream-json"]));
    process.env.CURSOR_STREAM_BIG = "1";
    const res = await agent.run(task);
    expect(res.ok).toBe(true);
    expect(await readFile(join(dir, "out.md"), "utf8")).toContain("now exports `subtract`");
    expect(res.usage).toMatchObject({ input: 8618, output: 200, cacheRead: 35968, cacheWrite: 0 });
    expect(said).toContain("reading math.mjs");
    expect(said).toContain("running ls");
    expect(said.at(-1)).toBe("writing its answer");
  }, 60_000);
});
