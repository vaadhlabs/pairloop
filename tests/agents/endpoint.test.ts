import { afterEach, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { execa } from "execa";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chat, EndpointAgent, outputLimit } from "../../src/agents/endpoint.js";
import type { AgentTask } from "../../src/agents/types.js";
import { agentFailure } from "../../src/steps/output.js";

type Seen = { url: string; headers: IncomingMessage["headers"]; body: any };
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  delete process.env.PAIRLOOP_TEST_KEY;
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

async function stub(reply: (seen: Seen) => { status?: number; body: unknown } | "hang") {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const s: Seen = { url: req.url ?? "", headers: req.headers, body: raw ? JSON.parse(raw) : null };
      seen.push(s);
      const out = reply(s);
      if (out === "hang") return;
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { seen, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

async function task(over: Partial<AgentTask> = {}, prompt = "PROMPT"): Promise<AgentTask> {
  const dir = await mkdtemp(join(tmpdir(), "pairloop-ep-"));
  dirs.push(dir);
  const promptFile = join(dir, "prompt.md");
  await writeFile(promptFile, prompt);
  return { role: "reviewer", mode: "read_only", cwd: dir, runDir: dir, promptFile, systemText: "SYS", timeoutMs: 30_000, outputFile: join(dir, "out.md"), ...over };
}

async function gitTask(over: Partial<AgentTask> = {}, prompt = "PROMPT"): Promise<AgentTask> {
  const t = await task(over, prompt);
  await execa("git", ["init", "-q"], { cwd: t.cwd });
  return t;
}

const openai = (text: string) => ({ body: { choices: [{ message: { content: text } }] } });

describe("endpoint agent", () => {
  it("endpoint: openai request shape and reply to outputFile", async () => {
    const s = await stub(() => openai("the reply"));
    const t = await task();
    const r = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(t);
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe("the reply");
    expect(r.exitCode).toBeNull();
    expect(await readFile(t.outputFile!, "utf8")).toBe("the reply");
    expect(s.seen[0]!.url).toBe("/v1/chat/completions");
    expect(s.seen[0]!.headers.authorization).toBeUndefined();
    expect(s.seen[0]!.body).toEqual({ model: "m1", stream: true, stream_options: { include_usage: true }, messages: [{ role: "system", content: "SYS" }, { role: "user", content: "PROMPT" }] });
  });

  it("endpoint: omits the system message when systemText is empty", async () => {
    const s = await stub(() => openai("x"));
    await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task({ systemText: "" }));
    expect(s.seen[0]!.body.messages).toEqual([{ role: "user", content: "PROMPT" }]);
  });

  it("endpoint: anthropic request shape", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-secret-123";
    const s = await stub(() => ({ body: { content: [{ type: "text", text: "a" }, { type: "tool_use" }, { type: "text", text: "b" }] } }));
    const t = await task();
    const r = await new EndpointAgent({ endpoint: s.base, model: "claude-x", api: "anthropic", api_key_env: "PAIRLOOP_TEST_KEY" }).run(t);
    expect(r.ok).toBe(true);
    expect(r.stdout).toBe("ab");
    const seen = s.seen[0]!;
    expect(seen.url).toBe("/v1/messages");
    expect(seen.headers["x-api-key"]).toBe("sk-secret-123");
    expect(seen.headers["anthropic-version"]).toBe("2023-06-01");
    expect(seen.body).toEqual({ model: "claude-x", max_tokens: 16000, stream: true, system: [{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }], messages: [{ role: "user", content: "PROMPT" }] });
  });

  it("endpoint: key read from env and never in output or log", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-secret-456";
    const s = await stub(() => openai("fine"));
    const t = await task();
    const r = await new EndpointAgent({ endpoint: s.base, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }).run(t);
    expect(s.seen[0]!.headers.authorization).toBe("Bearer sk-secret-456");
    expect(JSON.stringify(r)).not.toContain("sk-secret-456");

    const bad = await stub(() => ({ status: 401, body: "nope" }));
    const r2 = await new EndpointAgent({ endpoint: bad.base, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }).run(await task());
    expect(r2.ok).toBe(false);
    expect(JSON.stringify(r2)).not.toContain("sk-secret-456");

    delete process.env.PAIRLOOP_TEST_KEY;
    const r3 = await new EndpointAgent({ endpoint: s.base, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }).run(await task());
    expect(r3.ok).toBe(false);
    expect(r3.error).toBe("environment variable PAIRLOOP_TEST_KEY is not set");
    expect(r3.setup).toBe(true);
  });

  it("endpoint: edit mode writes nothing when a block is rejected, retries once with the reason, and applies the second answer", async () => {
    const bad = "=== FILE: a.txt ===\nnew a\n=== END FILE ===\n=== FILE: evil.txt ===\nx\n=== END FILE ===";
    const s = await stub((seen) => openai(s.seen.length === 1 ? bad : "=== FILE: a.txt ===\nnew a\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "sub/b.txt"] });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(true);
    expect(r.error).toBeUndefined();
    expect(await readFile(join(t.cwd, "a.txt"), "utf8")).toBe("new a\n");
    await expect(readFile(join(t.cwd, "evil.txt"), "utf8")).rejects.toThrow();
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toContain("PROMPT");
    expect(user).toContain("=== FILE: <path> ===");
    expect(user).toContain("=== END FILE ===");
    expect(user).toContain("a.txt\nsub/b.txt");
    // the retry: same system prompt, the original prompt, the first answer's headers and exactly what failed
    expect(s.seen).toHaveLength(2);
    expect(s.seen[1]!.body.messages[0]).toEqual(s.seen[0]!.body.messages[0]);
    const again = s.seen[1]!.body.messages[1].content as string;
    expect(again.startsWith(user)).toBe(true);
    expect(again.slice(user.length)).toBe(
      "\n\n---\nYour previous answer had these blocks:\n=== FILE: a.txt ===\n=== FILE: evil.txt ===\n\nNone of them were written, because:\n- evil.txt: not in the allowed paths\n\nSend the corrected blocks again; blocks that were fine must be sent again too.\n",
    );
    // the step's output keeps both answers and the retry
    expect(r.stdout).toContain(bad);
    expect(r.stdout).toContain("## retry");
    expect(r.stdout).toContain("## second answer");
  });

  it("endpoint: a SEARCH that matches nowhere or twice writes nothing, the retry names it, and the second answer applies", async () => {
    const editOf = (search: string, replace: string) => `=== EDIT: a.ts ===\n<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE\n=== END EDIT ===`;
    const pair = (search: string, replace: string) => `<<<<<<< SEARCH\n${search}\n=======\n${replace}\n>>>>>>> REPLACE`;
    const answers = [`=== EDIT: a.ts ===\n${pair("x = 1;", "x = 9;")}\n${pair("  missing();", "y")}\n=== END EDIT ===\n=== FILE: b.ts ===\nnew\n=== END FILE ===`, editOf("x = 1;\nend();", "x = 9;\nend();")];
    const s = await stub(() => openai(answers[s.seen.length - 1]!));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.ts", "b.ts"] });
    await writeFile(join(t.cwd, "a.ts"), "x = 1;\nmid();\nx = 1;\nend();\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const again = s.seen[1]!.body.messages[1].content as string;
    expect(again).toContain("Your previous answer had these blocks:\n=== EDIT: a.ts ===\n=== FILE: b.ts ===\n");
    // every failing pair is named, its SEARCH's first line as it was sent, indentation included
    expect(again).toContain(
      '- a.ts: the SEARCH text appears 2 times in a.ts; include more surrounding lines (SEARCH starting "x = 1;")\n- a.ts: the SEARCH text isn\'t in a.ts (SEARCH starting "  missing();")\n',
    );
    expect(r.ok).toBe(true);
    expect(await readFile(join(t.cwd, "a.ts"), "utf8")).toBe("x = 1;\nmid();\nx = 9;\nend();\n");
    // b.ts came only with the refused first answer, so it was never written
    await expect(readFile(join(t.cwd, "b.ts"), "utf8")).rejects.toThrow();
  });

  it("endpoint: a second bad answer fails the step, writes nothing and lists the reasons", async () => {
    const s = await stub(() => openai("=== EDIT: a.ts ===\n<<<<<<< SEARCH\nnope\n=======\ny\n>>>>>>> REPLACE\n<<<<<<< SEARCH\n=======\ny\n>>>>>>> REPLACE\n=== END EDIT ===\n=== EDIT: a.ts ===\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n=== END EDIT ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.ts"] });
    await writeFile(join(t.cwd, "a.ts"), "a\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(s.seen).toHaveLength(2);
    expect(r.ok).toBe(false);
    expect(r.error).toBe(
      'the edits could not be applied after one retry, so nothing was written:\n- a.ts: the SEARCH text isn\'t in a.ts (SEARCH starting "nope")\n- a.ts: an empty SEARCH; copy the lines to change from a.ts\n- a.ts: not checked: an earlier block for this path failed',
    );
    expect(await readFile(join(t.cwd, "a.ts"), "utf8")).toBe("a\n");
  });

  it("endpoint: the edit instructions describe EDIT and FILE blocks and list the writable paths", async () => {
    const s = await stub(() => openai("=== FILE: a.ts ===\nx\n=== END FILE ==="));
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await gitTask({ mode: "edit", allowedPaths: ["a.ts", "src/b.ts"] }));
    const user = s.seen[0]!.body.messages[1].content as string;
    const help = user.slice(user.indexOf("Editing instructions."));
    for (const marker of ["=== EDIT: <path> ===", "<<<<<<< SEARCH", "=======", ">>>>>>> REPLACE", "=== END EDIT ===", "=== FILE: <path> ===", "=== END FILE ==="]) {
      expect(help).toContain(marker);
    }
    expect(help).toMatch(/file that already exists, write an EDIT block/);
    expect(help).toMatch(/create a new file, or to rewrite a file almost completely, write a FILE block/);
    expect(help).toMatch(/SEARCH must copy the current lines exactly, indentation included/);
    const flat = help.replace(/\s+/g, " ");
    expect(flat).toContain("Each SEARCH must match the file as the pairs before it have changed it");
    expect(flat).toContain("a line of 7 or more <, = or > characters, use a longer run than any in that text");
    expect(flat).toContain("If a file's text is mostly such marker lines, prefer a FILE block");
    expect(help).toContain("Only these paths may be written:\na.ts\nsrc/b.ts\n\nAnything outside the blocks is ignored.");
  });

  it("endpoint: the retry gets only the time the role has left", async () => {
    const s = await stub(() => (s.seen.length === 1 ? openai("=== FILE: nope.txt ===\nx\n=== END FILE ===") : "hang"));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt"], timeoutMs: 600 });
    const began = Date.now();
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(Date.now() - began).toBeLessThan(1100);
    expect(r).toMatchObject({ ok: false, timedOut: true, error: "timed out after 0.6 s" });
    expect(r.stdout).toContain("## retry");
  });

  it("endpoint: when no file can be written the step fails at once: no retry, nothing written, the model is told nothing", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const s = await stub(() => openai("=== FILE: a.txt ===\nA\n=== END FILE ===\n=== FILE: ro/b.txt ===\nB\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "ro/b.txt"] });
    await mkdir(join(t.cwd, "ro"));
    await chmod(join(t.cwd, "ro"), 0o555);
    try {
      const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
      expect(s.seen).toHaveLength(1);
      expect(r.ok).toBe(false);
      expect(r.error).toMatch(/^writing the files failed, so nothing was written:\n- ro\/b\.txt: write failed: [^\n]+$/);
      await expect(readFile(join(t.cwd, "a.txt"), "utf8")).rejects.toThrow();
    } finally {
      await chmod(join(t.cwd, "ro"), 0o755);
    }
  });

  it("endpoint: a reply with no blocks gets one retry that says why; a second with none fails the step", async () => {
    const s = await stub(() => openai("I did nothing"));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await gitTask({ mode: "edit", allowedPaths: ["a.txt"] }));
    expect(s.seen).toHaveLength(2);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect((s.seen[1]!.body.messages[1].content as string).slice(user.length)).toBe(
      "\n\n---\nNothing in your previous answer was written: no blocks found; markers must start at the beginning of a line.\n\nSend the blocks again.\n",
    );
    expect(r.ok).toBe(false);
    expect(r.error).toBe("no FILE or EDIT blocks in the reply");
  });

  it("endpoint: a reply that tries to call a tool gets a retry that says it can't, and to answer with blocks now", async () => {
    const toolCall = await readFile(new URL("../fixtures/endpoint/fix-2-tool-call.txt", import.meta.url), "utf8");
    const shapes = [
      toolCall,
      "<function=read_file>\n<parameter=path>a.txt</parameter>\n</function>",
      '{"tool_calls": [{"type": "function", "function": {"name": "read_file"}}]}',
      '{"function_call": {"name": "read_file", "arguments": "{}"}}',
      '{"name": "read_file", "arguments": {"path": "a.txt"}}',
    ];
    for (const shape of shapes) {
      const s = await stub(() => openai(s.seen.length === 1 ? shape : "=== FILE: a.txt ===\nA\n=== END FILE ==="));
      const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt"] });
      const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
      expect(s.seen, shape).toHaveLength(2);
      const user = s.seen[0]!.body.messages[1].content as string;
      expect((s.seen[1]!.body.messages[1].content as string).slice(user.length), shape).toBe(
        "\n\n---\nNothing in your previous answer was written: it tried to call a tool.\n\nYou can't call tools or read more files here. Everything you may see is in the prompt above; if something you need isn't there, make the best change you can with what you have, and say what you couldn't check in a line before the blocks. Answer with FILE or EDIT blocks now.\n",
      );
      expect(r.ok, r.error).toBe(true);
    }
  });

  it("endpoint: the editing instructions say how to close a pair and then the block", async () => {
    const s = await stub(() => openai("=== FILE: a.txt ===\nA\n=== END FILE ==="));
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await gitTask({ mode: "edit", allowedPaths: ["a.txt"] }));
    expect(s.seen[0]!.body.messages[1].content).toContain(
      "\n- Close every pair with >>>>>>> REPLACE (the same number of > as the < that opened it), then end the block with === END EDIT ===.\n",
    );
  });

  it("endpoint: Raj's fix-2 answer, a pair closed by END EDIT, applies on the first try", async () => {
    const answer = await readFile(new URL("../fixtures/endpoint/fix-2-unclosed-pair.txt", import.meta.url), "utf8");
    const s = await stub(() => openai(answer));
    const t = await gitTask({ mode: "edit", allowedPaths: ["admit-mock/README.md"] });
    await mkdir(join(t.cwd, "admit-mock"));
    await writeFile(join(t.cwd, "admit-mock", "README.md"), "## Tests\n\n`npm test` checks the mock's answers against the OpenAPI file, with every\nfield it sends required to be one the file names.\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok, r.error).toBe(true);
    expect(s.seen).toHaveLength(1);
    expect(await readFile(join(t.cwd, "admit-mock", "README.md"), "utf8")).toContain("so run `pnpm install` at the\nrepo root first.\n");
  });

  it("endpoint: after a reply with no blocks, a second answer with blocks applies", async () => {
    const s = await stub(() => openai(s.seen.length === 1 ? "  === FILE: a.txt ===\nA\n=== END FILE ===" : "=== FILE: a.txt ===\nA\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt"] });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok, r.error).toBe(true);
    expect(await readFile(join(t.cwd, "a.txt"), "utf8")).toBe("A\n");
  });

  it("editor prompt: a file that isn't UTF-8 is named as refused, its text never shown, and a block for it is refused", async () => {
    const s = await stub(() => openai("=== FILE: l1.txt ===\ncafe\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["l1.txt", "ok.txt"] });
    await writeFile(join(t.cwd, "l1.txt"), Buffer.from("SECRET-LATIN1 caf\xe9\n", "latin1"));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).not.toContain("SECRET-LATIN1");
    expect(user).toContain("### l1.txt\n(l1.txt isn't UTF-8 text, so it can't be edited here. Don't send a block for it.)");
    expect(user.split("Only these paths may be written:\n")[1]!.split("\n\nAnything outside")[0]).toBe("ok.txt");
    expect(r.ok).toBe(false);
    expect(r.error).toContain("- l1.txt: l1.txt isn't UTF-8 text, so it can't be edited here");
    expect(await readFile(join(t.cwd, "l1.txt"), "latin1")).toBe("SECRET-LATIN1 caf\xe9\n");
  });

  it("endpoint: edit with no allowed paths fails before any request", async () => {
    const s = await stub(() => openai("x"));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task({ mode: "edit" }));
    expect(r.ok).toBe(false);
    expect(r.error).toBe("no allowed paths for edit");
    expect(s.seen).toHaveLength(0);
  });

  it("endpoint: HTTP 500 gives ok false with status in error", async () => {
    const s = await stub(() => ({ status: 500, body: "boom" }));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task());
    expect(r.ok).toBe(false);
    expect(r.error).toBe("HTTP 500: boom");
  });

  it("endpoint: timeout and abort", async () => {
    const s = await stub(() => "hang");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task({ timeoutMs: 100 }));
    expect(r.ok).toBe(false);
    expect(r.timedOut).toBe(true);
    expect(r.error).toBe("timed out after 0.1 s");

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const r2 = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task({ signal: ac.signal }));
    expect(r2.ok).toBe(false);
    expect(r2.timedOut).toBe(false);
    expect(r2.error).toBe("aborted");
  });

  it("endpoint: edit prompt carries the current text of each allowed file and marks new ones", async () => {
    const s = await stub(() => openai("=== FILE: a.txt ===\nnew a\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "sub/new.txt"] });
    await writeFile(join(t.cwd, "a.txt"), "OLD CONTENT OF A\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(true);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toContain("### a.txt\n\n--- begin a.txt ---\nOLD CONTENT OF A\n--- end a.txt ---");
    expect(user).toMatch(/sub\/new\.txt\s*\(new file/);
  });

  it("endpoint: a file over the cap is not sent and a block for it is refused", async () => {
    const s = await stub(() => openai("=== FILE: big.txt ===\nshort\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["big.txt"] });
    await writeFile(join(t.cwd, "big.txt"), "y".repeat(200_001));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("big.txt");
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).not.toContain("y".repeat(1000));
    expect(user).toMatch(/big\.txt\s*\(200,001 characters; over the 200,000-character limit/);
    expect((await readFile(join(t.cwd, "big.txt"), "utf8")).length).toBe(200_001);
  });

  it("endpoint: a planner gets the project's file list, capped", async () => {
    const s = await stub(() => openai("plan"));
    const t = await task({ role: "planner", timeoutMs: 60_000 });
    await execa("git", ["init", "-q"], { cwd: t.cwd });
    await mkdir(join(t.cwd, "src"));
    for (let i = 0; i < 2005; i++) await writeFile(join(t.cwd, "src", `f${i}.ts`), "");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok, r.error).toBe(true);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).not.toContain("File list unavailable");
    expect(user).toContain("src/f0.ts");
    expect(user).toContain("showing 2,000 of");
    // prompt.md (the task's own file) sorts first and takes one of the 2,000 slots.
    expect(user.split("\n").filter((l) => l.startsWith("src/f") || l === "prompt.md").length).toBe(2000);
  }, 60_000);

  it("endpoint: a planner outside a git repo is told the file list is unavailable, and why", async () => {
    const s = await stub(() => openai("plan"));
    const t = await task({ role: "planner" });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok, r.error).toBe(true);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toMatch(/^PROMPT\n\n---\nFile list unavailable: .*not a git repository/s);
  });

  it("endpoint: a reviewer gets no file list", async () => {
    const s = await stub(() => openai("ok"));
    const t = await task();
    await execa("git", ["init", "-q"], { cwd: t.cwd });
    await writeFile(join(t.cwd, "visible.ts"), "");
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(s.seen[0]!.body.messages[1].content).toBe("PROMPT");
  });

  it("endpoint: an error body that echoes the key is redacted", async () => {
    process.env.PAIRLOOP_TEST_KEY = "sk-echoed-789";
    const s = await stub(() => ({ status: 401, body: "bad key sk-echoed-789 for this org" }));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m", api_key_env: "PAIRLOOP_TEST_KEY" }).run(await task());
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("sk-echoed-789");
    expect(r.error).toBe("HTTP 401: bad key [redacted] for this org");
    expect(r.stderr).toBe("bad key [redacted] for this org");
  });

  it("editor prompt: ignored path is never shown", async () => {
    const s = await stub(() => openai("=== FILE: .env ===\nTOKEN=changed\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["src/a.ts", ".env"] });
    await writeFile(join(t.cwd, ".gitignore"), ".env\n");
    await writeFile(join(t.cwd, ".env"), "TOKEN=hunter2-super-secret\n");
    await mkdir(join(t.cwd, "src"));
    await writeFile(join(t.cwd, "src/a.ts"), "export const a = 1;\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const body = JSON.stringify(s.seen[0]!.body);
    expect(body).not.toContain("hunter2");
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toMatch(/\.env\s*\(not shown: ignored by git\)/);
    expect(user).toContain("export const a = 1;");
    expect(user).not.toMatch(/Only these paths may be written:[\s\S]*\.env/);
    expect(r.ok).toBe(false);
    expect(await readFile(join(t.cwd, ".env"), "utf8")).toBe("TOKEN=hunter2-super-secret\n");
  });

  it("editor prompt: an ignored file that git tracks (force-added) is shown and writable", async () => {
    const s = await stub(() => openai("=== FILE: build/keep.txt ===\nnew\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["build/keep.txt"] });
    await writeFile(join(t.cwd, ".gitignore"), "build/\n");
    await mkdir(join(t.cwd, "build"));
    await writeFile(join(t.cwd, "build/keep.txt"), "tracked on purpose\n");
    await execa("git", ["add", "-f", "build/keep.txt"], { cwd: t.cwd });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toContain("tracked on purpose");
    expect(user).not.toMatch(/build\/keep\.txt\s*\(not shown/);
    expect(r.ok).toBe(true);
    expect(await readFile(join(t.cwd, "build/keep.txt"), "utf8")).toBe("new\n");
  });

  it("editor prompt: a tracked symlink to an ignored file is refused, and its target never shown", async () => {
    const s = await stub(() => openai("=== FILE: env-link ===\nTOKEN=changed\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["env-link"] });
    await writeFile(join(t.cwd, ".gitignore"), ".env\n");
    await writeFile(join(t.cwd, ".env"), "TOKEN=hunter2-super-secret\n");
    await symlink(".env", join(t.cwd, "env-link"));
    await execa("git", ["add", "env-link", ".gitignore"], { cwd: t.cwd });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(JSON.stringify(s.seen[0]!.body)).not.toContain("hunter2");
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toMatch(/env-link\s*\(not shown: /);
    expect(r.ok).toBe(false);
    expect(await readFile(join(t.cwd, ".env"), "utf8")).toBe("TOKEN=hunter2-super-secret\n");
  });

  it("editor: ignored path is not writable, even when it doesn't exist yet", async () => {
    const reply = "=== FILE: secrets/new.txt ===\nx\n=== END FILE ===\n=== FILE: ok.txt ===\ny\n=== END FILE ===";
    const s = await stub(() => openai(reply));
    const t = await gitTask({ mode: "edit", allowedPaths: ["secrets/new.txt", "ok.txt"] });
    await writeFile(join(t.cwd, ".gitignore"), "secrets/\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("the edits could not be applied after one retry, so nothing was written:\n- secrets/new.txt: ignored by git");
    await expect(readFile(join(t.cwd, "secrets/new.txt"), "utf8")).rejects.toThrow();
    await expect(readFile(join(t.cwd, "ok.txt"), "utf8")).rejects.toThrow();
  });

  it("editor prompt: total size capped at 400000 characters", async () => {
    const s = await stub(() => openai("=== FILE: f3.txt ===\nx\n=== END FILE ==="));
    const names = ["f1.txt", "f2.txt", "f3.txt"];
    const t = await gitTask({ mode: "edit", allowedPaths: names });
    // two fit beside the editing instructions, the third doesn't
    for (const n of names) await writeFile(join(t.cwd, n), "z".repeat(198_000));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user.length).toBeLessThanOrEqual(400_000);
    expect(user).toMatch(/### f3\.txt\n\(not shown: over the size limit/);
    expect(user).not.toMatch(/Only these paths may be written:[\s\S]*f3\.txt/);
    expect(r.ok).toBe(false);
    expect(r.error).toContain("- f3.txt: over the size limit");
  });

  it("editor prompt: the base prompt counts toward the 400000 cap", async () => {
    const s = await stub(() => openai("nothing"));
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "b.txt"] }, "P".repeat(5_000));
    await writeFile(join(t.cwd, "a.txt"), "z".repeat(199_000));
    await writeFile(join(t.cwd, "b.txt"), "z".repeat(199_000));
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user.length).toBeLessThanOrEqual(400_000);
    expect(user).toMatch(/### b\.txt\n\(not shown: over the size limit/);
  });

  it("editor: a new path under an ignored directory is refused whatever its case", async () => {
    const s = await stub(() => openai("=== FILE: Secrets/new.txt ===\nx\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["Secrets/new.txt", "ok.txt"] });
    await writeFile(join(t.cwd, ".gitignore"), "secrets/\n");
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toMatch(/Secrets\/new\.txt\s*\(not shown: ignored by git\)/);
    expect(r.ok).toBe(false);
    await expect(readFile(join(t.cwd, "Secrets/new.txt"), "utf8")).rejects.toThrow();
    await expect(readFile(join(t.cwd, "secrets/new.txt"), "utf8")).rejects.toThrow();
  });

  it("editor: a new path under a symlinked directory is refused, and the retry without it applies", async () => {
    const reply = "=== FILE: link/new ===\nx\n=== END FILE ===\n=== FILE: ok.txt ===\ny\n=== END FILE ===";
    const s = await stub(() => openai(s.seen.length === 1 ? reply : "=== FILE: ok.txt ===\ny\n=== END FILE ==="));
    const t = await gitTask({ mode: "edit", allowedPaths: ["link/new", "ok.txt"] });
    await mkdir(join(t.cwd, "secrets"));
    await symlink("secrets", join(t.cwd, "link"));
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(true);
    expect(s.seen[1]!.body.messages[1].content).toContain("- link/new: under a symlinked directory");
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user).toMatch(/link\/new\s*\(not shown: under a symlinked directory\)/);
    await expect(readFile(join(t.cwd, "secrets/new"), "utf8")).rejects.toThrow();
    expect(await readFile(join(t.cwd, "ok.txt"), "utf8")).toBe("y\n");
  });

  it("editor prompt: refused paths are not listed as writable", async () => {
    const s = await stub(() => openai("nothing"));
    const t = await gitTask({ mode: "edit", allowedPaths: ["big.txt", "ok.txt", "../out.txt", ".git/config"] });
    await writeFile(join(t.cwd, "big.txt"), "y".repeat(200_001));
    await writeFile(join(t.cwd, "ok.txt"), "fine\n");
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    const list = user.split("Only these paths may be written:\n")[1]!.split("\n\nAnything outside")[0]!;
    expect(list).toBe("ok.txt");
  });
  it("editor prompt: notes after the last admitted file never push the prompt past the cap", async () => {
    const s = await stub(() => openai("nothing"));
    const refused = Array.from({ length: 60 }, (_, i) => `refused/${"d".repeat(40)}-${i}/new.txt`);
    const newOnes = Array.from({ length: 30 }, (_, i) => `fresh/${"n".repeat(40)}-${i}.txt`);
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "b.txt", ...refused, ...newOnes] });
    await writeFile(join(t.cwd, ".gitignore"), "refused/\n");
    await writeFile(join(t.cwd, "a.txt"), "z".repeat(199_000));
    // leaves room for almost nothing after it
    await writeFile(join(t.cwd, "b.txt"), "z".repeat(199_000 - 1_500));
    await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    const user = s.seen[0]!.body.messages[1].content as string;
    expect(user.length).toBeLessThanOrEqual(400_000);
    expect(user).toContain("### a.txt");
    expect(user).toMatch(/\(not shown: ignored by git\)/);
  });

  it("endpoint: user:pass@ URL sends Basic auth and the password never appears in results or errors", async () => {
    const s = await stub(() => openai("ok"));
    const url = s.base.replace("http://", "http://alice:p%40ss-w0rd@");
    const r = await new EndpointAgent({ endpoint: url, model: "m" }).run(await task());
    expect(r.ok).toBe(true);
    expect(s.seen[0]!.headers.authorization).toBe(`Basic ${Buffer.from("alice:p@ss-w0rd").toString("base64")}`);
    expect(s.seen[0]!.url).toBe("/v1/chat/completions");

    const echo = await stub((seen) => ({ status: 401, body: `denied for ${seen.headers.authorization} p@ss-w0rd` }));
    const bad = await new EndpointAgent({ endpoint: echo.base.replace("http://", "http://alice:p%40ss-w0rd@"), model: "m" }).run(await task());
    expect(bad.ok).toBe(false);
    const everything = JSON.stringify(bad);
    expect(everything).not.toContain("p@ss-w0rd");
    expect(everything).not.toContain("p%40ss-w0rd");
    expect(everything).not.toContain(Buffer.from("alice:p@ss-w0rd").toString("base64"));

    const down = await new EndpointAgent({ endpoint: "http://alice:p%40ss-w0rd@127.0.0.1:1/v1", model: "m" }).run(await task());
    expect(down.ok).toBe(false);
    expect(JSON.stringify(down)).not.toContain("p%40ss-w0rd");
    expect(JSON.stringify(down)).not.toContain("p@ss-w0rd");
  });

  it("endpoint: a raw @ in the password goes to the right host as Basic auth and no part of it leaks", async () => {
    const token = Buffer.from("alice:p@ss-word").toString("base64");
    const s = await stub((seen) => ({ status: 500, body: `no luck for ${seen.headers.authorization} p@ss-word, ss-word, please` }));
    const r = await new EndpointAgent({ endpoint: s.base.replace("http://", "http://alice:p@ss-word@"), model: "m" }).run(await task());
    expect(s.seen).toHaveLength(1);
    expect(s.seen[0]!.headers.authorization).toBe(`Basic ${token}`);
    expect(r.ok).toBe(false);
    const everything = JSON.stringify(r);
    for (const part of ["p@ss-word", "ss-word", token]) expect(everything).not.toContain(part);
    // the one-letter piece before the @ is not hidden on its own: "please" stays readable
    expect(r.error).toBe("HTTP 500: no luck for Basic [redacted] [redacted], [redacted], please");
    // a short password is still hidden whole
    const short = await stub(() => ({ status: 500, body: "pw wrong: pw" }));
    const r2 = await new EndpointAgent({ endpoint: short.base.replace("http://", "http://u:pw@"), model: "m" }).run(await task());
    expect(r2.error).toBe("HTTP 500: [redacted] wrong: [redacted]");
  });

});

/** A server that answers each request with `answer(req, res)`, for replies the JSON stub can't shape. */
async function raw(answer: (req: IncomingMessage, res: import("node:http").ServerResponse, body: any) => void) {
  const bodies: any[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.on("data", (c) => (text += c));
    req.on("end", () => {
      const body = text ? JSON.parse(text) : null;
      bodies.push({ headers: req.headers, body });
      answer(req, res, body);
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { bodies, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1` };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sse = { "content-type": "text/event-stream" };
const oaChunk = (t: string) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: t } }] })}\n\n`;
const anChunk = (t: string) => `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } })}\n\n`;

describe("endpoint chat: streamed answers", () => {
  // The bug this guards: Node's fetch (undici) gives up when no response headers arrive within 300 s, whatever the
  // role's timeout says. chat() now uses node:http, which has no such limit; only timeout_s and the abort signal
  // end a request. A test can't sensibly wait 300 s, so this one checks a late, slow answer is read in full.
  it("an answer that starts late and streams slowly is read in full", async () => {
    const s = await raw(async (_req, res) => {
      await sleep(1000);
      res.writeHead(200, sse);
      for (const part of ["one ", "two ", "three ", "four"]) {
        res.write(oaChunk(part));
        await sleep(400);
      }
      res.end("data: [DONE]\n\n");
    });
    const r = await chat({ endpoint: s.base }, "", "m", "SYS", "hi", { timeoutMs: 20_000 });
    expect(r).toMatchObject({ ok: true, text: "one two three four" });
  });

  it("a server that is slower than the role timeout gives timedOut, also mid-stream", async () => {
    const late = await raw(() => {});
    const r = await chat({ endpoint: late.base }, "", "m", undefined, "hi", { timeoutMs: 300 });
    expect(r).toEqual({ ok: false, error: "timed out after 0.3 s", timedOut: true });

    const slow = await raw(async (_req, res) => {
      res.writeHead(200, sse);
      res.write(oaChunk("partial"));
    });
    const r2 = await chat({ endpoint: slow.base }, "", "m", undefined, "hi", { timeoutMs: 300 });
    expect(r2).toEqual({ ok: false, error: "timed out after 0.3 s", timedOut: true });
  });

  it("OpenAI events, Anthropic events and plain JSON give the same text", async () => {
    const text = "héllo wörld — done";
    const oa = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
      // events split across writes, a multi-byte character split across writes, a comment line, a usage chunk
      const all = `: keep-alive\n\n${oaChunk("héllo ")}${oaChunk("wörld — ")}data: {"choices":[],"usage":{"total_tokens":3}}\n\n${oaChunk("done")}data: [DONE]\n\n`;
      const bytes = Buffer.from(all);
      const cut = bytes.indexOf(Buffer.from("ö")) + 1;
      res.write(bytes.subarray(0, 7));
      res.write(bytes.subarray(7, cut));
      res.end(bytes.subarray(cut));
    });
    const an = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"content":[]}}\n\n`);
      res.write(`event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n`);
      res.write(`event: ping\ndata: {"type":"ping"}\n\n`);
      for (const t of ["héllo ", "wörld — ", "done"]) res.write(anChunk(t));
      res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    });
    const plainOa = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
    });
    const plainAn = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "héllo wörld" }, { type: "text", text: " — done" }] }));
    });
    const opts = { timeoutMs: 10_000 };
    expect(await chat({ endpoint: oa.base }, "", "m", undefined, "hi", opts)).toMatchObject({ ok: true, text });
    expect(await chat({ endpoint: an.base, api: "anthropic" }, "k", "m", undefined, "hi", opts)).toMatchObject({ ok: true, text });
    expect(await chat({ endpoint: plainOa.base }, "", "m", undefined, "hi", opts)).toMatchObject({ ok: true, text });
    expect(await chat({ endpoint: plainAn.base, api: "anthropic" }, "k", "m", undefined, "hi", opts)).toMatchObject({ ok: true, text });
  });

  it("asks for a stream and keeps the auth headers as they were", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("ok")}data: [DONE]\n\n`);
    });
    await chat({ endpoint: s.base }, "sk-1", "m", undefined, "hi", { timeoutMs: 5000 });
    await chat({ endpoint: s.base.replace("http://", "http://al:pw@") }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    await chat({ endpoint: s.base.replace("http://", "http://al:pw@"), api: "anthropic" }, "sk-2", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(s.bodies.map((b) => b.body.stream)).toEqual([true, true, true]);
    expect(s.bodies[0].headers.authorization).toBe("Bearer sk-1");
    expect(s.bodies[1].headers.authorization).toBe(`Basic ${Buffer.from("al:pw").toString("base64")}`);
    expect(s.bodies[2].headers["x-api-key"]).toBe("sk-2");
    expect(s.bodies[2].headers["anthropic-version"]).toBe("2023-06-01");
    expect(s.bodies[2].headers.authorization).toBe(`Basic ${Buffer.from("al:pw").toString("base64")}`);
    expect(s.bodies[0].headers["content-type"]).toBe("application/json");
  });

  it("HTTP 401 with the key echoed gives the scrubbed first line, and the whole scrubbed body as stderr", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end("bad key sk-echoed-1 for this org\nsecond line sk-echoed-1");
    });
    const r = await chat({ endpoint: s.base }, "sk-echoed-1", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, error: "HTTP 401: bad key [redacted] for this org", stderr: "bad key [redacted] for this org\nsecond line [redacted]" });
  });

  it("an error event in the stream is an error, scrubbed", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(anChunk("part"));
      res.end(`event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded for sk-ev-22"}}\n\n`);
    });
    const r = await chat({ endpoint: s.base, api: "anthropic" }, "sk-ev-22", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("sk-ev-22");
    expect(r.ok === false && r.error).toBe("the endpoint sent an error: Overloaded for [redacted]");
  });

  it("connection refused says so in plain words, naming the endpoint without its user and password", async () => {
    const r = await chat({ endpoint: "http://alice:p%40ss-w0rd@127.0.0.1:1/v1/" }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, error: "no answer from http://127.0.0.1:1/v1 (connection refused)" });
  });

  it("a connection that drops mid-answer says the answer didn't finish", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(oaChunk("half"));
      setTimeout(() => res.socket?.destroy(), 50);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r).toEqual({ ok: false, error: `the connection to ${s.base} closed before the answer finished` });
  });

  it("a stream that closes cleanly without its end is an unfinished answer, in either shape", async () => {
    const oa = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(oaChunk("half an answ"));
    });
    const an = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(anChunk("half an answ"));
    });
    for (const [s, api] of [[oa, undefined], [an, "anthropic"]] as const) {
      const r = await chat({ endpoint: s.base, ...(api ? { api } : {}) }, "", "m", undefined, "hi", { timeoutMs: 5000 });
      expect(r).toEqual({ ok: false, error: `the connection to ${s.base} closed before the answer finished` });
    }
  });

  it("an OpenAI chunk with a finish_reason ends the answer even without [DONE]", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("all ")}data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }] })}\n\n`);
    });
    expect(await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 5000 })).toMatchObject({ ok: true, text: "all done" });
  });

  it("an answer cut at the model's output limit is marked, streamed or whole, in either shape", async () => {
    const oa = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("cut")}data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`);
    });
    const an = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(anChunk("cut"));
      res.write(`event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n`);
      res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    });
    const oaJson = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "cut" }, finish_reason: "length" }] }));
    });
    const anJson = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "cut" }], stop_reason: "max_tokens" }));
    });
    for (const [s, api] of [[oa, undefined], [an, "anthropic"], [oaJson, undefined], [anJson, "anthropic"]] as const) {
      const r = await chat({ endpoint: s.base, ...(api ? { api } : {}) }, "", "m", undefined, "hi", { timeoutMs: 5000 });
      expect(r).toMatchObject({ ok: true, text: "cut", truncated: true });
    }
  });

  it("an edit cut at the output limit fails; a read-only step keeps the text", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("=== FILE: a.txt ===\nnew a\n=== END FILE ===\n=== FILE: b.txt ===\nhal")}data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "length" }] })}\n\ndata: [DONE]\n\n`);
    });
    const t = await gitTask({ mode: "edit", allowedPaths: ["a.txt", "b.txt"] });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(t);
    expect(r.ok).toBe(false);
    expect(r.error).toBe("the model stopped at its output limit before finishing");
    await expect(readFile(join(t.cwd, "a.txt"), "utf8")).rejects.toThrow();

    const ro = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task());
    expect(ro.ok).toBe(true);
    expect(ro.stdout).toContain("=== FILE: a.txt ===");
  });

  it("an error event's message is cut to its first line", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`data: ${JSON.stringify({ error: { message: "model crashed\n  at frame 1\n  at frame 2" } })}\n\n`);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r.ok === false && r.error).toBe("the endpoint sent an error: model crashed");
  });

  it("the user name is hidden from errors along with the password", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(403, { "content-type": "text/plain" });
      res.end("user alice-admin may not use this model");
    });
    const r = await chat({ endpoint: s.base.replace("http://", "http://alice-admin:pw-1234@") }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r.ok === false && r.error).toBe("HTTP 403: user [redacted] may not use this model");
  });

  it("a redirect names where it points, scrubbed", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(307, { location: "https://elsewhere.example/v1/chat/completions?key=sk-redir-5" });
      res.end();
    });
    const r = await chat({ endpoint: s.base }, "sk-redir-5", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r.ok === false && r.error).toBe("HTTP 307 -> https://elsewhere.example/v1/chat/completions?key=[redacted]");
  });

  it("an upper-case HTTPS:// address is sent over https", async () => {
    const r = await chat({ endpoint: "HTTPS://127.0.0.1:1/v1" }, "", "m", undefined, "hi", { timeoutMs: 5000 });
    expect(r.ok === false && r.error).toBe("no answer from HTTPS://127.0.0.1:1/v1 (connection refused)");
  });

  it("an event stream sent with the wrong content type is still read as one", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`${oaChunk("streamed ")}${oaChunk("anyway")}data: [DONE]\n\n`);
    });
    expect(await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 5000 })).toMatchObject({ ok: true, text: "streamed anyway" });
  });
});


describe("endpoint chat: token counts for progress", () => {
  it("counts characters / 4 while the server sends no usage, reasoning included, and says it is an estimate", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning_content: "thinking" } }] })}\n\n`);
      res.write(oaChunk("12345678"));
      res.end("data: [DONE]\n\n");
    });
    const seen: Array<[number, boolean]> = [];
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 5000, onTokens: (n, a) => seen.push([n, a]) });
    expect(r).toMatchObject({ ok: true, text: "12345678" });
    expect(seen.at(-1)).toEqual([4, true]);
    expect(seen.map(([n]) => n)).toEqual([...seen.map(([n]) => n)].sort((a, b) => a - b));
  });

  it("uses the server's own count once it sends one", async () => {
    const oa = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(oaChunk("abcdabcd"));
      res.write(`data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"completion_tokens":7}}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    const seen: Array<[number, boolean]> = [];
    await chat({ endpoint: oa.base }, "", "m", undefined, "hi", { timeoutMs: 5000, onTokens: (n, a) => seen.push([n, a]) });
    // the server's count replaces the estimate (chunks may arrive together, so only the last report is fixed)
    expect(seen.at(-1)).toEqual([7, false]);

    const an = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.write(`event: message_start\ndata: {"type":"message_start","message":{"usage":{"output_tokens":1}}}\n\n`);
      res.write(anChunk("abcdabcdabcd"));
      res.write(`event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n`);
      res.end(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    });
    const seen2: Array<[number, boolean]> = [];
    await chat({ endpoint: an.base, api: "anthropic" }, "k", "m", undefined, "hi", { timeoutMs: 5000, onTokens: (n, a) => seen2.push([n, a]) });
    // message_start's 1 is the answer's first token, not its count; message_delta's total wins
    expect(seen2.at(-1)).toEqual([5, false]);
    expect(seen2.some(([n, a]) => n === 1 && !a)).toBe(false);
  });

  it("the agent's count adds a retry's tokens to the first answer's", async () => {
    let calls = 0;
    const FIRST = "=== FILE: evil.txt ===\nx\n=== END FILE ===\n";
    const SECOND = "=== FILE: a.txt ===\nok\n=== END FILE ===\n";
    const s = await raw((_req, res) => {
      calls++;
      res.writeHead(200, sse);
      // the first answer writes a path it may not; the second is fine
      res.write(oaChunk(calls === 1 ? FIRST : SECOND));
      res.end("data: [DONE]\n\n");
    });
    const seen: number[] = [];
    const agent = new EndpointAgent({ endpoint: s.base, model: "qwen", timeout_s: 30 });
    expect(agent.label).toBe("qwen");
    expect(agent.countsTokens).toBe(true);
    const r = await agent.run(await gitTask({ mode: "edit", allowedPaths: ["a.txt"], onTokens: (n) => seen.push(n) }));
    expect(r.ok).toBe(true);
    expect(calls).toBe(2);
    expect(seen.at(-1)).toBe(Math.ceil(FIRST.length / 4) + Math.ceil(SECOND.length / 4));
  });
});

describe("endpoint: output limit field", () => {
  it("hosted OpenAI gets max_completion_tokens, which its newer models require; every other OpenAI-style server gets max_tokens", () => {
    expect(outputLimit("https://api.openai.com/v1", 64)).toEqual({ max_completion_tokens: 64 });
    expect(outputLimit("https://user:pw@API.OpenAI.com:443/v1/", 64)).toEqual({ max_completion_tokens: 64 });
    expect(outputLimit("http://127.0.0.1:1234/v1", 64)).toEqual({ max_tokens: 64 });
    expect(outputLimit("https://openrouter.ai/api/v1", 64)).toEqual({ max_tokens: 64 });
    expect(outputLimit("https://api.openai.com.evil.example/v1", 64)).toEqual({ max_tokens: 64 });
    expect(outputLimit("not a url", 64)).toEqual({ max_tokens: 64 });
  });
});

describe("endpoint usage", () => {
  const none = { input: null, cacheWrite: null, cacheRead: null, output: null };
  const opts = { timeoutMs: 10_000 };
  const an = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;

  it("an OpenAI-style stream reports prompt, cached and completion tokens", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 1000 }, completion_tokens: 80 } })}\n\ndata: [DONE]\n\n`);
    });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task());
    expect(r.usage).toEqual({ input: 200, cacheWrite: null, cacheRead: 1000, output: 80 });
    expect(r.model).toBe("m1");
    expect(s.bodies[0].body.stream_options).toEqual({ include_usage: true });
  });

  it("an OpenAI-style usage without cached tokens leaves cacheRead null", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "x" } }], usage: { prompt_tokens: 30, completion_tokens: 4 } }));
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(r.ok && r.usage).toEqual({ input: 30, cacheWrite: null, cacheRead: null, output: 4 });
  });

  it("an Anthropic-style stream reports all four token kinds", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(
        an("message_start", { message: { usage: { input_tokens: 50, cache_creation_input_tokens: 10, cache_read_input_tokens: 900, output_tokens: 1 } } }) +
        anChunk("hello") +
        an("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 70 } }) +
        an("message_stop", {}),
      );
    });
    const r = await new EndpointAgent({ endpoint: s.base, model: "claude-x", api: "anthropic" }).run(await task());
    expect(r.usage).toEqual({ input: 50, cacheWrite: 10, cacheRead: 900, output: 70 });
  });

  it("a whole Anthropic JSON answer reports its usage too", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text: "x" }], usage: { input_tokens: 5, output_tokens: 6 } }));
    });
    const r = await chat({ endpoint: s.base, api: "anthropic" }, "k", "m", undefined, "hi", opts);
    expect(r.ok && r.usage).toEqual({ input: 5, cacheWrite: null, cacheRead: null, output: 6 });
  });

  it("a server that says nothing about usage gives all nulls, never zeros", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: [DONE]\n\n`);
    });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task());
    expect(r.usage).toEqual(none);
  });

  it("a server that rejects stream_options is asked again without it", async () => {
    const s = await raw((_req, res, body) => {
      if (body.stream_options) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: "unknown field stream_options" }));
      }
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: [DONE]\n\n`);
    });
    const res = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task());
    expect(res.ok).toBe(true);
    expect(s.bodies).toHaveLength(2);
    expect(s.bodies[1].body.stream_options).toBeUndefined();
    expect(res.usage).toEqual(none);
  });

  it("a strict server's 422 naming stream_options is asked again without it", async () => {
    const s = await raw((_req, res, body) => {
      if (body.stream_options) {
        res.writeHead(422, { "content-type": "application/json" });
        return res.end(JSON.stringify({ detail: [{ type: "extra_forbidden", loc: ["body", "stream_options"], msg: "Extra inputs are not permitted" }] }));
      }
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: [DONE]\n\n`);
    });
    const res = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task());
    expect(res.ok).toBe(true);
    expect(s.bodies).toHaveLength(2);
    expect(s.bodies[1].body.stream_options).toBeUndefined();
  });

  it("an Anthropic-style gateway that refuses the cache_control block is asked again with a plain string system", async () => {
    const s = await raw((_req, res, body) => {
      if (typeof body.system !== "string") {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "system: Input should be a valid string; cache_control is not supported" } }));
      }
      res.writeHead(200, sse);
      res.end(anChunk("hi") + an("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } }) + an("message_stop", {}));
    });
    const res = await new EndpointAgent({ endpoint: s.base, model: "claude-x", api: "anthropic" }).run(await task());
    expect(res.ok).toBe(true);
    expect(res.stdout).toBe("hi");
    expect(s.bodies).toHaveLength(2);
    expect(s.bodies[0].body.system).toEqual([{ type: "text", text: "SYS", cache_control: { type: "ephemeral" } }]);
    expect(s.bodies[1].body.system).toBe("SYS");
    expect(s.bodies[1].body.messages).toEqual([{ role: "user", content: "PROMPT" }]);
  });

  it("an Anthropic-style 400 that names neither system nor cache_control is not asked again", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "max_tokens: too large" } }));
    });
    const r = await chat({ endpoint: s.base, api: "anthropic" }, "", "m", "SYS", "hi", opts);
    expect(r.ok).toBe(false);
    expect(s.bodies).toHaveLength(1);
  });

  it("an OpenAI-style body never carries cache_control", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: [DONE]\n\n`);
    });
    await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(await task());
    expect(JSON.stringify(s.bodies[0].body)).not.toContain("cache_control");
  });

  it("a 400 that doesn't mention stream_options is not asked again", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "bad model" }));
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(r.ok).toBe(false);
    expect(s.bodies).toHaveLength(1);
  });

  it("an edit answer re-asked by the retry adds both calls' usage", async () => {
    let n = 0;
    const s = await raw((_req, res) => {
      n++;
      res.writeHead(200, sse);
      const text = n === 1 ? "no blocks here" : "FILE: a.txt\n```\nhello\n```\n";
      res.end(`${oaChunk(text)}data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100 * n, prompt_tokens_details: { cached_tokens: 10 }, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
    });
    const t = await gitTask({ mode: "edit", role: "implementer", allowedPaths: ["a.txt"] });
    const r = await new EndpointAgent({ endpoint: s.base, model: "m1" }).run(t);
    expect(s.bodies).toHaveLength(2);
    expect(r.usage).toEqual({ input: 90 + 190, cacheWrite: null, cacheRead: 20, output: 10 });
  });
});

describe("endpoint provider quirks", () => {
  const fixture = (name: string) => readFile(new URL(`../fixtures/endpoint/quirks/${name}`, import.meta.url), "utf8");
  const opts = { timeoutMs: 10_000 };
  const usageChunk = (u: object) => `data: ${JSON.stringify({ choices: [], usage: u })}\n\n`;

  it("reasoning text in a separate field is not part of the answer", async () => {
    const s = await raw(async (_req, res) => {
      res.writeHead(200, sse);
      res.end(await fixture("deepseek-reasoning-stream.sse"));
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(r.ok && r.text).toBe("=== FILE: a.txt ===\nhi\n=== END FILE ===");
    if (r.ok) expect(r.text).not.toContain("thinking");
    expect(r.ok && r.usage).toEqual({ input: 40, cacheWrite: null, cacheRead: null, output: 35 });
  });

  it("reasoning text still counts toward the live estimate", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "x".repeat(400) } }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning: "y".repeat(400) } }] })}\n\n` +
        `${oaChunk("ok")}data: [DONE]\n\n`,
      );
    });
    const seen: Array<[number, boolean]> = [];
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, onTokens: (n, approx) => seen.push([n, approx]) });
    expect(r.ok && r.text).toBe("ok");
    expect(seen.at(-1)).toEqual([Math.ceil(802 / 4), true]);
  });

  it("only the fields a provider names are reasoning, and a reasoning field is never in the text", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "hidden", content: "shown" } }] })}\n\ndata: [DONE]\n\n`);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, quirks: { reasoningFields: ["reasoning_content"] } });
    expect(r.ok && r.text).toBe("shown");
  });

  it("openrouter requests ask for usage", async () => {
    const s = await raw(async (_req, res) => {
      res.writeHead(200, sse);
      res.end(await fixture("openrouter-usage-stream.sse"));
    });
    // the stub listens on 127.0.0.1, so the openrouter quirks are handed in; quirksFor's host match is tested in quirks.test.ts
    const { quirksFor } = await import("../../src/agents/quirks.js");
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, quirks: quirksFor("https://openrouter.ai/api/v1") });
    expect(s.bodies[0].body.usage).toEqual({ include: true });
    expect(s.bodies[0].body.stream_options).toEqual({ include_usage: true });
    expect(r.ok && r.usage).toEqual({ input: 194, cacheWrite: null, cacheRead: 0, output: 24 });
  });

  it("other hosts send no usage field", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("hi")}data: [DONE]\n\n`);
    });
    await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(s.bodies[0].body).not.toHaveProperty("usage");
  });

  it("running usage totals end on the last one", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(
        `${oaChunk("a")}${usageChunk({ prompt_tokens: 100, completion_tokens: 3 })}` +
        `${oaChunk("b")}${usageChunk({ prompt_tokens: 100, completion_tokens: 9 })}` +
        `${oaChunk("c")}${usageChunk({ prompt_tokens: 100, completion_tokens: 20 })}data: [DONE]\n\n`,
      );
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(r.ok && r.usage).toEqual({ input: 100, cacheWrite: null, cacheRead: null, output: 20 });
  });

  it("a later chunk without usage keeps the last one", async () => {
    const s = await raw((_req, res) => {
      res.writeHead(200, sse);
      res.end(`${oaChunk("a")}${usageChunk({ prompt_tokens: 7, completion_tokens: 2 })}${oaChunk("b")}data: ${JSON.stringify({ choices: [{ delta: {} }], usage: null })}\n\ndata: [DONE]\n\n`);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", opts);
    expect(r.ok && r.usage).toEqual({ input: 7, cacheWrite: null, cacheRead: null, output: 2 });
  });

  /** A clock that moves only when the call waits or a test moves it, so no 429 test waits on real time. */
  const START = Date.parse("2026-12-12T10:00:00.000Z");
  function fakeClock() {
    const c = { t: START, waits: [] as number[], now: () => c.t, sleep: async (ms: number) => void (c.waits.push(ms), (c.t += ms)) };
    return c;
  }
  const busy = (retryAfter: string | null, text = "busy") => (_req: IncomingMessage, res: import("node:http").ServerResponse) => {
    res.writeHead(429, retryAfter === null ? {} : { "retry-after": retryAfter });
    res.end(text);
  };

  it("a 429 with Retry-After waits and retries once", async () => {
    let n = 0;
    const s = await raw(async (_req, res) => {
      if (++n === 1) {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
        return res.end(await fixture("rate-limit-429.json"));
      }
      res.writeHead(200, sse);
      res.end(`${oaChunk("fine")}data: [DONE]\n\n`);
    });
    const clock = fakeClock();
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock });
    expect(r.ok && r.text).toBe("fine");
    expect(s.bodies).toHaveLength(2);
    expect(clock.waits).toEqual([30_000]);
  });

  it("a second 429 fails with the provider's message", async () => {
    const s = await raw(async (_req, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
      res.end(await fixture("rate-limit-429.json"));
    });
    const clock = fakeClock();
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, clock });
    expect(s.bodies).toHaveLength(2);
    expect(clock.waits).toEqual([0]);
    expect(r).toMatchObject({ ok: false, error: `127.0.0.1:${new URL(s.base).port} refused the request (429): Rate limit exceeded: free-models-per-min. Try again shortly.` });
    expect(!r.ok && r.limit).toBeUndefined();
  });

  it("a 429 whose wait is longer than the call has left is a limit until then, not a retry", async () => {
    const s = await raw(busy("120", "slow down"));
    const clock = fakeClock();
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock });
    expect(s.bodies).toHaveLength(1);
    expect(clock.waits).toEqual([]);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error).toContain("refused the request (429): slow down");
    expect(r.error).toContain("it asks to wait 120 s, longer than the call has left");
    expect(r.limit).toEqual({ message: r.error, resetsAt: "2026-12-12T10:02:00.000Z" });
  });

  it("a Retry-After as an HTTP date is read against the call's clock", async () => {
    const s = await raw(busy(new Date(START + 90_000).toUTCString()));
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock: fakeClock() });
    expect(s.bodies).toHaveLength(1);
    expect(!r.ok && r.limit?.resetsAt).toBe("2026-12-12T10:01:30.000Z");
  });

  it("a wait exactly as long as the time left is not taken; one that fits with time to spare is", async () => {
    const tight = await raw(busy("60"));
    const none = await chat({ endpoint: tight.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock: fakeClock() });
    expect(tight.bodies).toHaveLength(1);
    expect(!none.ok && none.limit?.resetsAt).toBe("2026-12-12T10:01:00.000Z");

    let n = 0;
    const roomy = await raw((_req, res) => {
      if (++n === 1) return busy("60")(_req, res);
      res.writeHead(200, sse);
      res.end(`${oaChunk("fine")}data: [DONE]\n\n`);
    });
    const clock = fakeClock();
    const one = await chat({ endpoint: roomy.base }, "", "m", undefined, "hi", { timeoutMs: 90_000, clock });
    expect(roomy.bodies).toHaveLength(2);
    expect(clock.waits).toEqual([60_000]);
    expect(one.ok && one.text).toBe("fine");
  });

  it("a 429 after the wait whose next wait doesn't fit is a limit too", async () => {
    const s = await raw(busy("40"));
    const clock = fakeClock();
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock });
    // one wait of 40 s, then 20 s left and another 40 s asked for
    expect(s.bodies).toHaveLength(2);
    expect(clock.waits).toEqual([40_000]);
    expect(!r.ok && r.limit?.resetsAt).toBe("2026-12-12T10:01:20.000Z");
  });

  it("time a stream_options retry used counts against the 429 wait", async () => {
    const clock = fakeClock();
    let n = 0;
    const s = await raw((_req, res) => {
      if (++n === 1) {
        // the first answer took 40 s of the call's 60
        clock.t += 40_000;
        res.writeHead(400);
        return res.end("unknown field stream_options");
      }
      busy("30")(_req, res);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { timeoutMs: 60_000, clock });
    expect(s.bodies).toHaveLength(2);
    expect(clock.waits).toEqual([]);
    expect(!r.ok && r.limit?.resetsAt).toBe("2026-12-12T10:01:10.000Z");
  });

  it("a 429 without Retry-After fails at once", async () => {
    const s = await raw(busy(null, ""));
    const clock = fakeClock();
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, clock });
    expect(s.bodies).toHaveLength(1);
    expect(clock.waits).toEqual([]);
    expect(!r.ok && r.error).toContain("refused the request (429): no message");
    expect(!r.ok && r.limit).toBeUndefined();
  });

  it("a 429 retry and a stream_options retry are separate", async () => {
    let n = 0;
    const s = await raw((_req, res, body) => {
      n++;
      if (n === 1) {
        res.writeHead(429, { "retry-after": "0" });
        return res.end("busy");
      }
      if (body.stream_options) {
        res.writeHead(400);
        return res.end("unknown field stream_options");
      }
      res.writeHead(200, sse);
      res.end(`${oaChunk("ok")}data: [DONE]\n\n`);
    });
    const r = await chat({ endpoint: s.base }, "", "m", undefined, "hi", { ...opts, clock: fakeClock() });
    expect(r.ok && r.text).toBe("ok");
    expect(s.bodies).toHaveLength(3);
  });

  it("the endpoint agent hands the limit on, so the run pauses until the time the provider gave", async () => {
    const s = await raw(busy("3600", "daily cap reached"));
    const before = Date.now();
    const r = await new EndpointAgent({ endpoint: s.base, model: "m" }).run(await task({ timeoutMs: 10_000 }));
    const after = Date.now();
    expect(r.ok).toBe(false);
    expect(r.error).toContain("refused the request (429): daily cap reached");
    const at = Date.parse(r.limit?.resetsAt ?? "");
    expect(at).toBeGreaterThanOrEqual(before + 3_600_000);
    expect(at).toBeLessThanOrEqual(after + 3_600_000);
    expect(agentFailure("reviewer", r).limit).toMatchObject({ role: "reviewer", resetsAt: r.limit!.resetsAt });
  });
});
