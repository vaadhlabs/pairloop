import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProcess } from "../../src/agents/process.js";
import { finishResult } from "../../src/agents/process.js";
import type { AgentTask } from "../../src/agents/types.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "pairloop-proc-"));
  dirs.push(d);
  return d;
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
async function allGone(pids: number[], ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pids.every((p) => !alive(p))) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return pids.every((p) => !alive(p));
}

describe("runProcess", () => {
  it("captures stdout and exit code", async () => {
    const cwd = await tmp();
    const r = await runProcess(["node", "-e", "process.stdout.write('hi');process.stderr.write('err');process.exit(3)"], { cwd, timeoutMs: 10_000 });
    expect(r.exitCode).toBe(3);
    expect(r.timedOut).toBe(false);
    expect(r.stdout).toBe("hi");
    expect(r.stderr).toBe("err");
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("passes input and env", async () => {
    const cwd = await tmp();
    const r = await runProcess(
      ["node", "-e", "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(s+process.env.PAIRLOOP_T))"],
      { cwd, timeoutMs: 10_000, input: "in-", env: { PAIRLOOP_T: "env" } },
    );
    expect(r.stdout).toBe("in-env");
  });

  it("resolves with an error result when the binary is missing", async () => {
    const cwd = await tmp();
    const r = await runProcess(["pairloop-no-such-binary-xyz"], { cwd, timeoutMs: 5_000 });
    expect(r.exitCode).not.toBe(0);
    expect(r.timedOut).toBe(false);
  });

  it.skipIf(process.platform === "win32")("kills process tree on timeout", async () => {
    const cwd = await tmp();
    const code =
      "const {spawn}=require('node:child_process');" +
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore',detached:false});" +
      "console.log(JSON.stringify([process.pid,c.pid]));setTimeout(()=>{},60000)";
    const r = await runProcess(["node", "-e", code], { cwd, timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    const pids = JSON.parse(r.stdout.trim()) as number[];
    expect(pids).toHaveLength(2);
    expect(await allGone(pids, 3000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("background child in same group is killed after leader exits 0", async () => {
    const cwd = await tmp();
    const code =
      "const {spawn}=require('node:child_process');" +
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});" +
      "c.unref();console.log(c.pid)";
    const r = await runProcess(["node", "-e", code], { cwd, timeoutMs: 10_000 });
    expect(r.exitCode).toBe(0);
    expect(await allGone([Number(r.stdout.trim())], 3000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("child holding stdout does not turn exit 0 into a timeout", async () => {
    const cwd = await tmp();
    const code =
      "const {spawn}=require('node:child_process');" +
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:['ignore','inherit','inherit']});" +
      "c.unref();console.log(c.pid)";
    const t0 = Date.now();
    const r = await runProcess(["node", "-e", code], { cwd, timeoutMs: 8000 });
    expect(Date.now() - t0).toBeLessThan(4000);
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    expect(await allGone([Number(r.stdout.trim())], 3000)).toBe(true);
  });

  it.skipIf(process.platform === "win32")("maxBuffer overflow sweeps the children too", async () => {
    const cwd = await tmp();
    const code =
      "const {spawn}=require('node:child_process');" +
      "const c=spawn(process.execPath,['-e','setTimeout(()=>{},60000)'],{stdio:'ignore'});" +
      "console.log(c.pid);process.stdout.write('x'.repeat(100000));setTimeout(()=>{},60000)";
    const r = await runProcess(["node", "-e", code], { cwd, timeoutMs: 8000, maxBuffer: 1000 });
    expect(r.timedOut).toBe(false);
    expect(await allGone([Number(r.stdout.split("\n")[0])], 3000)).toBe(true);
  });

  it("abort signal stops it without marking timedOut", async () => {
    const cwd = await tmp();
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const t0 = Date.now();
    const r = await runProcess(["node", "-e", "setTimeout(()=>{},60000)"], { cwd, timeoutMs: 30_000, signal: ac.signal });
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });

  it("returns at once when the signal is already aborted", async () => {
    const cwd = await tmp();
    const r = await runProcess(["node", "-e", "setTimeout(()=>{},60000)"], { cwd, timeoutMs: 30_000, signal: AbortSignal.abort() });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).not.toBe(0);
  });
});

describe("finishResult", () => {
  const base = (over: Partial<AgentTask> = {}): AgentTask => ({
    role: "implementer", mode: "edit", cwd: "/", runDir: "/", promptFile: "/p", systemText: "", timeoutMs: 1000, ...over,
  });
  const raw = { exitCode: 0, timedOut: false, stdout: "o", stderr: "", durationMs: 5 };

  it("exit 0 without expected output is a failure", async () => {
    const d = await tmp();
    const outputFile = join(d, "out.md");
    const r = await finishResult(base({ outputFile }), raw);
    expect(r.ok).toBe(false);
    expect(r.error).toBe(`exited 0 but wrote no output to ${outputFile}`);
  });

  it("empty output file is a failure", async () => {
    const d = await tmp();
    const outputFile = join(d, "out.md");
    await writeFile(outputFile, "");
    expect((await finishResult(base({ outputFile }), raw)).ok).toBe(false);
  });

  it("reads output when present", async () => {
    const d = await tmp();
    const outputFile = join(d, "out.md");
    await writeFile(outputFile, "done");
    const r = await finishResult(base({ outputFile }), raw);
    expect(r).toMatchObject({ ok: true, output: "done", exitCode: 0, timedOut: false });
  });

  it("ok without an outputFile", async () => {
    expect((await finishResult(base(), raw)).ok).toBe(true);
  });

  it("a program that isn't there is named, without the rest of its command line", async () => {
    const raw = await runProcess(["pairloop-no-such-tool", "the whole prompt"], { cwd: tmpdir(), timeoutMs: 5000 });
    expect(raw).toMatchObject({ exitCode: null, missing: "pairloop-no-such-tool", stderr: "pairloop-no-such-tool: not found" });
    const r = await finishResult({ role: "implementer", mode: "edit", cwd: tmpdir(), runDir: tmpdir(), promptFile: "p", systemText: "", timeoutMs: 5000 } as AgentTask, raw);
    expect(r.error).toBe("pairloop-no-such-tool was not found; is it installed and on PATH?");
    expect(r.setup).toBe(true);
  });

  it("reports timeout, exit code and abort", async () => {
    expect((await finishResult(base(), { ...raw, exitCode: null, timedOut: true })).error).toBe("timed out after 1 s");
    expect((await finishResult(base(), { ...raw, exitCode: 2 })).error).toBe("exited with code 2");
    const ac = new AbortController();
    ac.abort();
    const r = await finishResult(base({ signal: ac.signal }), { ...raw, exitCode: null });
    expect(r.error).toBe("aborted");
    expect(r.ok).toBe(false);
  });
});
