import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CommandAgent, argvTooLong, dashSafe, templateAgent } from "../../src/agents/command.js";
import { PRESETS, PRESET_NAMES, type Preset } from "../../src/agents/presets.js";
import type { AgentTask } from "../../src/agents/types.js";
import type { RoleConfig } from "../../src/config/schema.js";

const echo = [process.execPath, fileURLToPath(new URL("../fixtures/bin/echo-agent.mjs", import.meta.url))];
const rc = (o: Partial<RoleConfig> = {}): RoleConfig => ({ agent: "x", timeout_s: 60, ...o });

const dirs: string[] = [];
beforeEach(() => {
  // a key in the developer's own environment would reach the child and hide what the preset set
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CURSOR_API_KEY;
});
afterEach(async () => {
  delete process.env.ECHO_WRITE;
  delete process.env.PAIRLOOP_TEST_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.CURSOR_API_KEY;
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function setup(prompt = "do the thing", over: Partial<AgentTask> = {}): Promise<AgentTask> {
  const dir = await mkdtemp(join(tmpdir(), "pairloop-cmd-"));
  dirs.push(dir);
  const promptFile = join(dir, "prompt.md");
  await writeFile(promptFile, prompt);
  return {
    role: "implementer", mode: "edit", cwd: dir, runDir: dir, promptFile,
    systemText: "RULES", timeoutMs: 20000, ...over,
  };
}

type Echo = { argv: string[]; stdin: string; openaiKey: string | null; anthropicKey: string | null; cursorKey: string | null };
const echoed = (stdout: string) => JSON.parse(stdout) as Echo;

describe("template agent", () => {
  it("template: null placeholder drops flag and value", async () => {
    const task = await setup("p", { model: undefined });
    const agent = templateAgent("t", { read_only: [], edit: [...echo, "--keep", "a", "--model", "{model}", "{prompt_file}"] } as never, rc());
    const r = await agent.run(task);
    expect(r.ok).toBe(true);
    const argv = echoed(r.stdout).argv;
    expect(argv).not.toContain("--model");
    expect(argv.slice(0, 2)).toEqual(["--keep", "a"]);
    expect(argv).toHaveLength(3);
  });

  it("template: {endpoint} never carries the user and password", async () => {
    const task = await setup("p");
    const agent = templateAgent("t", { read_only: [], edit: [...echo, "--base", "{endpoint}"] } as never, rc({ endpoint: "http://alice:s3cret@llm.internal:8080/v1" }));
    const argv = echoed((await agent.run(task)).stdout).argv;
    expect(argv).toEqual(["--base", "http://llm.internal:8080/v1"]);
  });

  it("template: prompt_file substituted", async () => {
    const task = await setup("hello");
    const agent = templateAgent("t", { read_only: [], edit: [...echo, "--m={model}", "{prompt_file}", "{prompt}"] } as never, rc({ model: "m1" }));
    const r = await agent.run(task);
    const argv = echoed(r.stdout).argv;
    expect(argv[0]).toBe("--m=m1");
    expect(argv[1]).toBe(join(task.cwd, "prompt.with-rules.md"));
    expect(argv[2]).toBe("RULES\n\nhello");
  });
});

describe("command agent", () => {
  it("command: rules prepended when rulesVia is prompt", async () => {
    const task = await setup("body");
    const agent = new CommandAgent("gemini", PRESETS.gemini!, rc(), echo);
    const r = await agent.run(task);
    expect(r.ok).toBe(true);
    expect(echoed(r.stdout).argv[1]).toBe("RULES\n\nbody");
    expect(await readFile(task.promptFile, "utf8")).toBe("body");
    expect(await readFile(join(task.cwd, "prompt.with-rules.md"), "utf8")).toBe("RULES\n\nbody");
  });

  it("command: claude-code read_only argv has allowedTools and no acceptEdits", async () => {
    const task = await setup("plan it", { mode: "read_only", role: "reviewer", model: "opus" });
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc({ extra_args: ["--extra"] }), echo).run(task);
    const e = echoed(r.stdout);
    expect(e.argv).toContain("--allowedTools=Read,Grep,Glob");
    expect(e.argv).not.toContain("acceptEdits");
    expect(e.argv).not.toContain("--permission-mode");
    const deny = e.argv[e.argv.indexOf("--disallowedTools") + 1]!.split(",");
    expect(deny).toEqual(expect.arrayContaining(["Edit", "Write", "MultiEdit", "NotebookEdit", "Bash"]));
    expect(e.argv.find((a) => a.startsWith("--allowedTools="))).not.toContain("Bash");
    expect(e.argv.slice(e.argv.indexOf("--model"), e.argv.indexOf("--model") + 2)).toEqual(["--model", "opus"]);
    expect(e.argv.at(-1)).toBe("--extra");
    expect(e.argv).toContain("RULES");
    expect(e.stdin).toBe("plan it");
  });

  it("command: claude-code with noTools passes --tools \"\" --strict-mcp-config and none of the read-only tool flags", async () => {
    const task = await setup("review it", { mode: "read_only", role: "reviewer", noTools: true });
    const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo);
    expect(agent.canDisableTools).toBe(true);
    const argv = echoed((await agent.run(task)).stdout).argv;
    expect(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 3)).toEqual(["--tools", "", "--strict-mcp-config"]);
    expect(argv.some((a) => a.startsWith("--mcp-config"))).toBe(false);
    expect(argv).not.toContain("--allowedTools");
    expect(argv).not.toContain("--disallowedTools");
  });

  it("command: a preset that can't turn tools off ignores noTools", async () => {
    const task = await setup("p", { mode: "read_only", role: "reviewer" });
    const plain = echoed((await new CommandAgent("codex", PRESETS.codex!, rc(), echo).run(task)).stdout).argv;
    const off = echoed((await new CommandAgent("codex", PRESETS.codex!, rc(), echo).run({ ...task, noTools: true })).stdout).argv;
    expect(off).toEqual(plain);
    expect(new CommandAgent("codex", PRESETS.codex!, rc(), echo).canDisableTools).toBeUndefined();
  });

  it("command: claude-code edit argv uses acceptEdits", async () => {
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo).run(await setup());
    const argv = echoed(r.stdout).argv;
    expect(argv).toContain("acceptEdits");
    expect(argv).not.toContain("--allowedTools");
  });

  it("command: claude-code passes --mcp-config only when the task has one; other presets have no helperArgs", async () => {
    const withIt = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo).run(await setup("p", { mcpConfigPath: "/x/mcp.json" }));
    const argv = echoed(withIt.stdout).argv;
    expect(argv).toContain("--mcp-config=/x/mcp.json");
    expect(argv).toContain("--allowedTools=mcp__pairloop-helper");
    expect(argv.filter((a) => a.startsWith("--allowedTools"))).toHaveLength(1);
    const without = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo).run(await setup());
    expect(echoed(without.stdout).argv.filter((a) => a.startsWith("--mcp-config") || a.includes("mcp__"))).toEqual([]);
    const other = await new CommandAgent("codex", PRESETS.codex!, rc(), echo).run(await setup("p", { mcpConfigPath: "/x/mcp.json" }));
    expect(echoed(other.stdout).argv.filter((a) => a.startsWith("--mcp-config") || a.includes("mcp__"))).toEqual([]);
    expect(Object.entries(PRESETS).filter(([, p]) => p.helperArgs).map(([n]) => n)).toEqual(["claude-code"]);
  });

  it("claude with auth api_key runs bare with the key in its environment, never on argv", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-test-key";
    const task = await setup("p");
    const agent = new CommandAgent("claude-code", PRESETS["claude-code"]!, rc({ auth: "api_key", api_key_env: "PAIRLOOP_TEST_KEY" }), echo);
    const e = echoed((await agent.run(task)).stdout);
    expect(e.argv).toEqual(expect.arrayContaining(["--bare", "--add-dir", task.cwd]));
    expect(e.argv.join(" ")).not.toContain("sk-test-key");
    // stdout is scrubbed, so a key that comes back hidden is proof the child got exactly that variable
    expect(e.anthropicKey).toBe("[redacted]");
    expect(e.cursorKey).toBeNull();
  });

  it("claude with auth api_key keeps its allowed-tools and no-tools flags next to --bare", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-test-key";
    const mk = () => new CommandAgent("claude-code", PRESETS["claude-code"]!, rc({ auth: "api_key", api_key_env: "PAIRLOOP_TEST_KEY" }), echo);
    const review = echoed((await mk().run(await setup("p", { mode: "read_only", noTools: true }))).stdout).argv;
    expect(review).toEqual(expect.arrayContaining(["--bare", "--tools", "", "--strict-mcp-config"]));
    const plan = echoed((await mk().run(await setup("p", { mode: "read_only", mcpConfigPath: "/x/mcp.json" }))).stdout).argv;
    expect(plan).toContain("--bare");
    expect(plan.filter((a) => a.startsWith("--allowedTools"))).toHaveLength(1);
  });

  it("claude with auth login is unchanged", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-test-key";
    const task = await setup("p");
    const e = echoed((await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc({ api_key_env: "PAIRLOOP_TEST_KEY" }), echo).run(task)).stdout);
    expect(e.argv).not.toContain("--bare");
    expect(e.argv).not.toContain("--add-dir");
    expect(e.anthropicKey).toBeNull();
  });

  it("cursor-agent with auth api_key gets CURSOR_API_KEY and nothing new on argv", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-test-key";
    const task = await setup("p");
    const on = echoed((await new CommandAgent("cursor-agent", PRESETS["cursor-agent"]!, rc({ auth: "api_key", api_key_env: "PAIRLOOP_TEST_KEY" }), echo).run(task)).stdout);
    expect(on.cursorKey).toBe("[redacted]");
    expect(on.anthropicKey).toBeNull();
    expect(on.argv.join(" ")).not.toContain("sk-test-key");
    expect(on.argv).not.toContain("--bare");
    const off = echoed((await new CommandAgent("cursor-agent", PRESETS["cursor-agent"]!, rc({ api_key_env: "PAIRLOOP_TEST_KEY" }), echo).run(task)).stdout);
    expect(off.cursorKey).toBeNull();
  });

  it("command: aider argv has --no-auto-commits", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-test-123";
    const task = await setup("aider job");
    const agent = new CommandAgent("aider", PRESETS.aider!, rc({ endpoint: "http://x/v1", api_key_env: "PAIRLOOP_TEST_KEY" }), echo);
    const r = await agent.run(task);
    const e = echoed(r.stdout);
    expect(e.argv).toContain("--no-auto-commits");
    expect(e.argv).toContain("--no-dirty-commits");
    expect(e.argv).toContain("--yes-always");
    expect(e.argv).toContain("--no-gitignore");
    expect(e.argv).toContain("http://x/v1");
    expect(e.argv.join(" ")).not.toContain("sk-test-123");
    // stdout is scrubbed, so the child's echo of the key comes back hidden: proof it got exactly that key
    expect(e.openaiKey).toBe("[redacted]");
    expect(await readFile(e.argv[e.argv.indexOf("--message-file") + 1]!, "utf8")).toBe("RULES\n\naider job");
  });

  it("command: aider gets the endpoint without the user and password", async () => {
    const task = await setup("aider job");
    const agent = new CommandAgent("aider", PRESETS.aider!, rc({ endpoint: "http://alice:p@ss-word@llm.internal:8080/v1" }), echo);
    const argv = echoed((await agent.run(task)).stdout).argv;
    expect(argv[argv.indexOf("--openai-api-base") + 1]).toBe("http://llm.internal:8080/v1");
    expect(argv.join(" ")).not.toMatch(/alice|ss-word/);
  });

  it("command: parseOutput fills outputFile", async () => {
    const outputFile = join(await mkdtemp(join(tmpdir(), "pairloop-out-")), "sub", "out.md");
    dirs.push(join(outputFile, "..", ".."));
    const preset: Preset = { ...PRESETS.gemini!, parseOutput: () => "parsed text", parseCost: () => 0.25 };
    const r = await new CommandAgent("g", preset, rc(), echo).run(await setup("x", { outputFile }));
    expect(r.ok).toBe(true);
    expect(r.output).toBe("parsed text");
    expect(r.costUsd).toBe(0.25);
  });

  it("command: parseOutput leaves a file the agent wrote", async () => {
    const task = await setup("x", { outputFile: join(tmpdir(), `pairloop-own-${process.pid}.md`) });
    dirs.push(task.outputFile!);
    process.env.ECHO_WRITE = task.outputFile;
    const preset: Preset = { ...PRESETS.gemini!, parseOutput: () => "parsed text" };
    const r = await new CommandAgent("g", preset, rc(), echo).run(task);
    expect(r.output).toBe("written by echo-agent");
  });

  it("command: stdout used as output when agent writes no file", async () => {
    const task = await setup("x", { outputFile: join(tmpdir(), `pairloop-so-${process.pid}.md`) });
    dirs.push(task.outputFile!);
    const r = await new CommandAgent("g", PRESETS.gemini!, rc(), echo).run(task);
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.output!).argv).toBeDefined();
  });

  it("command: empty stdout with no file is still a failure", async () => {
    const task = await setup("x", { outputFile: join(tmpdir(), `pairloop-empty-${process.pid}.md`) });
    dirs.push(task.outputFile!);
    const preset: Preset = { ...PRESETS.gemini!, argv: () => ["-e", "0"] };
    const r = await new CommandAgent("g", preset, rc(), [process.execPath]).run(task);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("wrote no output");
  });

  it("command: argv prompt starting with a dash never starts with a dash", async () => {
    for (const name of ["cursor-agent", "grok", "opencode", "gemini"]) {
      const task = await setup("- bullet rule\n- another", { systemText: "" });
      const r = await new CommandAgent(name, PRESETS[name]!, rc(), echo).run(task);
      const argv = echoed(r.stdout).argv;
      const p = argv.find((a) => a.includes("bullet rule"))!;
      expect(p.startsWith("-"), name).toBe(false);
      expect(p).toContain("- bullet rule");
    }
    expect(dashSafe("plain")).toBe("plain");
  });

  it("command: agy argv uses -p with json output and no prompt as a bare dash-leading argv", async () => {
    const task = await setup("- bullet rule\n- another", { systemText: "" });
    const r = await new CommandAgent("agy", PRESETS.agy!, rc(), echo).run(task);
    const argv = echoed(r.stdout).argv;
    expect(argv[0]).toBe("-p");
    expect(argv[argv.indexOf("--output-format") + 1]).toBe("json");
    const p = argv.find((a) => a.includes("bullet rule"))!;
    expect(p.startsWith("-")).toBe(false);
    expect(PRESETS.agy!.readOnly).toBe(false);
  });

  it("command: argv length guard on win32 only", () => {
    const big = ["claude", "x".repeat(30001)];
    expect(argvTooLong("claude", big, "win32")).toMatch(/claude.*30\d{3} characters/);
    expect(argvTooLong("claude", big, "linux")).toBeNull();
    expect(argvTooLong("claude", ["claude", "short"], "win32")).toBeNull();
  });

  it("presets: names frozen; only claude-code and cursor-agent verified", () => {
    expect(PRESET_NAMES).toEqual(["claude-code", "codex", "cursor-agent", "grok", "gemini", "agy", "aider", "opencode"]);
    expect(Object.isFrozen(PRESET_NAMES)).toBe(true);
    expect(Object.entries(PRESETS).filter(([, p]) => p.verified).map(([n]) => n)).toEqual(["claude-code", "cursor-agent"]);
  });
});

describe("command agent on Windows", () => {
  it("windows: an argv-prompt preset gets a one-line pointer to the prompt file, rules inside it", async () => {
    const task = await setup("line one\nline two");
    const r = await new CommandAgent("gemini", PRESETS.gemini!, rc(), echo, "win32").run(task);
    expect(r.ok).toBe(true);
    const file = join(task.cwd, "prompt.with-rules.md");
    expect(echoed(r.stdout).argv[1]).toBe(`Read the task in ${file} and do it.`);
    expect(echoed(r.stdout).argv.some((a) => /[\r\n]/.test(a))).toBe(false);
    expect(await readFile(file, "utf8")).toBe("RULES\n\nline one\nline two");
  });

  it("command: on win32 claude rules go through --append-system-prompt-file", async () => {
    const task = await setup("body", { systemText: "RULES\nline two" });
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo, "win32").run(task);
    const e = echoed(r.stdout);
    expect(e.argv).not.toContain("--append-system-prompt");
    expect(e.argv.some((a) => /[\r\n]/.test(a))).toBe(false);
    const file = e.argv[e.argv.indexOf("--append-system-prompt-file") + 1]!;
    expect(file).toBe(join(task.runDir, "implementer.system.md"));
    expect(await readFile(file, "utf8")).toBe("RULES\nline two");
    expect(e.stdin).toBe("body");
  });

  it("command: is_error JSON result becomes the failure reason", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-fail-"));
    dirs.push(dir);
    const script = join(dir, "fail.mjs");
    await writeFile(script, `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Not logged in · Please run /login",total_cost_usd:0}));process.exit(1);`);
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, script]).run(await setup());
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.error).toContain("Not logged in");
    expect(r.error).not.toContain("exited with code");
  });

  it("command: is_error result keeps costUsd", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-failcost-"));
    dirs.push(dir);
    const script = join(dir, "fail.mjs");
    await writeFile(script, `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:true,result:"Not logged in",total_cost_usd:0.07}));process.exit(1);`);
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, script]).run(await setup());
    expect(r.ok).toBe(false);
    expect(r.costUsd).toBeCloseTo(0.07, 5);
  });

  it("claude-code result carries usage from its JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-usage-"));
    dirs.push(dir);
    const script = join(dir, "usage.mjs");
    await writeFile(script, `process.stdout.write(JSON.stringify({result:"ok",total_cost_usd:0.5,usage:{input_tokens:100,cache_creation_input_tokens:20,cache_read_input_tokens:3000,output_tokens:40}}));`);
    const res = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, script]).run(await setup());
    expect(res.usage).toEqual({ input: 100, cacheWrite: 20, cacheRead: 3000, output: 40 });
    expect(res.costUsd).toBe(0.5);
  });

  it("claude-code usage keeps null for a count its JSON leaves out, and none without a usage object", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-usage-"));
    dirs.push(dir);
    const partial = join(dir, "partial.mjs");
    await writeFile(partial, `process.stdout.write(JSON.stringify({result:"ok",usage:{input_tokens:7,output_tokens:2}}));`);
    const bare = join(dir, "bare.mjs");
    await writeFile(bare, `process.stdout.write(JSON.stringify({result:"ok",total_cost_usd:0.1}));`);
    const a = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, partial]).run(await setup());
    expect(a.usage).toEqual({ input: 7, cacheWrite: null, cacheRead: null, output: 2 });
    const b = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, bare]).run(await setup());
    expect(b.usage).toBeUndefined();
  });

  it("claude-code usage survives the parseFailure path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-usage-"));
    dirs.push(dir);
    const script = join(dir, "fail.mjs");
    await writeFile(script, `process.stdout.write(JSON.stringify({type:"result",is_error:true,result:"boom",usage:{input_tokens:5,cache_creation_input_tokens:0,cache_read_input_tokens:0,output_tokens:1}}));process.exit(1);`);
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, script]).run(await setup());
    expect(r.ok).toBe(false);
    expect(r.usage).toEqual({ input: 5, cacheWrite: 0, cacheRead: 0, output: 1 });
  });

  // a real `cursor-agent -p --output-format json` reply, Dec 12
  const CURSOR_REPLY = `{"type":"result","subtype":"success","is_error":false,"result":"ok","session_id":"19958f24-8e14-4886-9e50-44f507a62f91","usage":{"inputTokens":18387,"outputTokens":134,"cacheReadTokens":512,"cacheWriteTokens":0}}`;

  it("cursor-agent usage comes from the camel-case usage in its JSON, and it reports no cost", () => {
    const p = PRESETS["cursor-agent"]!;
    expect(p.parseUsage!(CURSOR_REPLY)).toEqual({ input: 18387, cacheWrite: 0, cacheRead: 512, output: 134 });
    expect(p.parseOutput!(CURSOR_REPLY)).toBe("ok");
    expect(p.parseCost).toBeUndefined();
    expect(p.parseUsage!(`{"result":"ok","usage":{"inputTokens":10,"outputTokens":2}}`)).toEqual({ input: 10, cacheWrite: null, cacheRead: null, output: 2 });
    expect(p.parseUsage!(`{"result":"ok"}`)).toBeNull();
    expect(p.parseUsage!("not json")).toBeNull();
  });

  it("cursor-agent result carries usage from its JSON", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-usage-"));
    dirs.push(dir);
    const script = join(dir, "cursor.mjs");
    await writeFile(script, `process.stdout.write(${JSON.stringify(CURSOR_REPLY)});`);
    const res = await new CommandAgent("cursor-agent", PRESETS["cursor-agent"]!, rc({ agent: "cursor-agent" }), [process.execPath, script]).run(await setup());
    expect(res.ok).toBe(true);
    expect(res.usage).toEqual({ input: 18387, cacheWrite: 0, cacheRead: 512, output: 134 });
    expect(res.costUsd).toBeUndefined();
  });

  it("command: is_error false with exit 0 stays ok", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-okjson-"));
    dirs.push(dir);
    const script = join(dir, "ok.mjs");
    await writeFile(script, `process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"done",total_cost_usd:0.01}));`);
    const r = await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), [process.execPath, script]).run(await setup());
    expect(r.ok).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(r.error).toBeUndefined();
  });

  /** A task shaped like a worktree run: the run folder is in the project, the agent works in the worktree. */
  async function worktreeTask(prompt: string): Promise<AgentTask> {
    const base = await mkdtemp(join(tmpdir(), "pairloop-wt-"));
    dirs.push(base);
    const runDir = join(base, ".pairloop", "runs", "r1");
    const cwd = join(base, ".pairloop", "worktrees", "r1");
    await mkdir(runDir, { recursive: true });
    await mkdir(cwd, { recursive: true });
    const promptFile = join(runDir, "prompt.md");
    await writeFile(promptFile, prompt);
    return { role: "implementer", mode: "edit", cwd, runDir, promptFile, systemText: "RULES", timeoutMs: 20000 };
  }

  it("windows: in a worktree run the pointer names a copy inside the worktree's own .pairloop/runs/<id>/", async () => {
    const task = await worktreeTask("line one\nline two");
    const r = await new CommandAgent("gemini", PRESETS.gemini!, rc(), echo, "win32").run(task);
    expect(r.ok).toBe(true);
    const file = join(task.cwd, ".pairloop", "runs", "r1", "prompt.with-rules.md");
    expect(echoed(r.stdout).argv[1]).toBe(`Read the task in ${file} and do it.`);
    expect(await readFile(file, "utf8")).toBe("RULES\n\nline one\nline two");
  });

  it("windows: a template's {prompt} in a worktree run points inside the worktree too", async () => {
    const task = await worktreeTask("a\nb");
    const agent = templateAgent("t", { read_only: [], edit: [...echo, "{prompt}"] } as never, rc(), "win32");
    const r = await agent.run(task);
    const file = join(task.cwd, ".pairloop", "runs", "r1", "prompt.with-rules.md");
    expect(echoed(r.stdout).argv[0]).toBe(`Read the task in ${file} and do it.`);
    expect(await readFile(file, "utf8")).toBe("RULES\n\na\nb");
  });

  it("windows: a template's {prompt} becomes the pointer too", async () => {
    const task = await setup("a\nb");
    const agent = templateAgent("t", { read_only: [], edit: [...echo, "{prompt}"] } as never, rc(), "win32");
    const r = await agent.run(task);
    expect(echoed(r.stdout).argv[0]).toBe(`Read the task in ${join(task.cwd, "prompt.with-rules.md")} and do it.`);
  });

  it("posix: argv prompts and the rules flag are unchanged", async () => {
    const task = await setup("x\ny");
    const g = echoed((await new CommandAgent("gemini", PRESETS.gemini!, rc(), echo, "linux").run(task)).stdout);
    expect(g.argv[1]).toBe("RULES\n\nx\ny");
    const c = echoed((await new CommandAgent("claude-code", PRESETS["claude-code"]!, rc(), echo, "darwin").run(task)).stdout);
    expect(c.argv).toContain("--append-system-prompt");
    expect(c.stdin).toBe("x\ny");
  });

  it("a tool that prints the role's key or the endpoint's user and password has them hidden in stdout, stderr and the error", async () => {
    process.env.PAIRLOOP_HIDE_KEY = "sk-printed-77";
    try {
      const script = `console.log("key sk-printed-77 user alice-admin pass s3cret-pw"); console.error("err sk-printed-77 s3cret-pw"); process.exit(2)`;
      const agent = templateAgent("t", { read_only: [], edit: [process.execPath, "-e", script] }, rc({ api_key_env: "PAIRLOOP_HIDE_KEY", endpoint: "http://alice-admin:s3cret-pw@llm.internal/v1" }));
      const r = await agent.run(await setup());
      expect(r.ok).toBe(false);
      expect(r.stdout).toBe("key [redacted] user [redacted] pass [redacted]");
      const all = JSON.stringify(r);
      for (const secret of ["sk-printed-77", "alice-admin", "s3cret-pw"]) expect(all).not.toContain(secret);
    } finally {
      delete process.env.PAIRLOOP_HIDE_KEY;
    }
  });
});

