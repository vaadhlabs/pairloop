import { readFile } from "node:fs/promises";
import { execa } from "execa";
import type { AgentResult, AgentTask } from "./types.js";
import { seconds } from "../util/time.js";
import { isWin, killGroupNow, signalGroup, trackGroup, untrackGroup } from "./groups.js";

export type RawResult = {
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  /** stdout and stderr interleaved; only when `all` was asked for. */
  all?: string;
  durationMs: number;
  /** The program that could not be started because it isn't there (ENOENT). */
  missing?: string;
};

export type RunOpts = {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  input?: string;
  /** Per-stream capture cap in bytes. Internal knob for tests; defaults to 10 MB. */
  maxBuffer?: number;
  /** Run argv[0] as a shell command line (tests.command and finding checks only). */
  shell?: boolean;
  /** Also capture stdout and stderr interleaved. */
  all?: boolean;
  /**
   * Sees each stdout line as it arrives; only the lines it returns true for are kept in `stdout`. Dropped lines
   * don't count toward the capture cap, so a tool that streams its whole session keeps only what is read later.
   */
  stdoutLine?: (line: string) => boolean;
};

const KILL_GRACE_MS = 5000;
// Captured stdout and stderr are each capped at 10 MB. A tool that floods
// output gets stopped instead of eating memory.
const MAX_BUFFER = 10 * 1024 * 1024;

/** SIGKILL the group (POSIX) or tree (Windows). Safe to call on a dead group. */
function sweepGroup(pid: number): void {
  if (isWin) {
    execa("taskkill", ["/T", "/F", "/PID", String(pid)], { reject: false, stdin: "ignore" }).catch(() => {});
  } else {
    signalGroup(pid, "SIGKILL");
  }
}

/** Kill the process and everything it spawned. Never throws. */
function killTree(pid: number | undefined): () => void {
  if (pid === undefined) return () => {};
  if (isWin) {
    execa("taskkill", ["/T", "/F", "/PID", String(pid)], { reject: false, stdin: "ignore" }).catch(() => {});
    return () => {};
  }
  signalGroup(pid, "SIGTERM");
  const timer = setTimeout(() => {
    signalGroup(pid, "SIGKILL");
  }, KILL_GRACE_MS);
  timer.unref();
  // Called once the leader has exited: drop the timer and sweep stragglers now.
  return () => {
    clearTimeout(timer);
    sweepGroup(pid);
  };
}

/** An execa line transform that keeps the lines `keep` returns true for; a throwing `keep` keeps the line. */
function lineFilter(keep: (line: string) => boolean) {
  return function* (line: unknown) {
    const text = typeof line === "string" ? line : String(line);
    let kept = true;
    try {
      kept = keep(text);
    } catch {
      /* a reader that fails must not lose the tool's output */
    }
    if (kept) yield text;
  };
}

export async function runProcess(argv: string[], opts: RunOpts): Promise<RawResult> {
  const start = Date.now();
  const done = (r: Omit<RawResult, "durationMs">): RawResult => ({ ...r, durationMs: Date.now() - start });

  if (opts.signal?.aborted) {
    return done({ exitCode: null, timedOut: false, stdout: "", stderr: "aborted before start" });
  }
  const [file, ...args] = argv;
  if (!file) return done({ exitCode: null, timedOut: false, stdout: "", stderr: "empty command" });

  let timedOut = false;
  let aborted = false;
  let sweep: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  let pid: number | undefined;

  try {
    const child = execa(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      extendEnv: true,
      input: opts.input,
      stdin: opts.input === undefined ? "ignore" : undefined,
      reject: false,
      all: opts.all ?? false,
      shell: opts.shell ?? false,
      cleanup: true,
      detached: !isWin,
      maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
      windowsHide: true,
      ...(opts.stdoutLine ? { stdout: { transform: lineFilter(opts.stdoutLine) } } : {}),
    });
    pid = child.pid;
    if (pid !== undefined) trackGroup(pid);

    // pairloop owns the agent's process group: once the leader exits (normal exit,
    // timeout, abort, buffer overflow), SIGKILL whatever is left in the group.
    // That also frees pipes held open by descendants, so `await child` returns
    // promptly with the real exit code. Descendants that start their own
    // session or group (setsid, detached) are out of reach and are not chased.
    child.nodeChildProcess.once("exit", () => {
      if (child.pid !== undefined) sweepGroup(child.pid);
    });

    const stop = () => {
      if (!sweep) sweep = killTree(child.pid);
    };
    timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, opts.timeoutMs);
    if (opts.signal) {
      onAbort = () => {
        aborted = true;
        stop();
      };
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }

    const r = await child;
    const text = (v: unknown): string => (typeof v === "string" ? v : "");
    let stderr = text(r.stderr);
    let all = opts.all ? text(r.all) : undefined;
    // a program that isn't there: say its name, not execa's message, which repeats the whole command line
    const missing = r.failed && r.exitCode === undefined && (r as { code?: unknown }).code === "ENOENT" && !opts.shell ? file : undefined;
    if (!stderr && r.failed && r.exitCode === undefined && !timedOut && !aborted) {
      stderr = missing ? `${missing}: not found` : r.shortMessage ?? r.message ?? "failed to start";
      if (opts.all && !all) all = stderr;
    }
    return done({
      exitCode: typeof r.exitCode === "number" ? r.exitCode : null,
      timedOut,
      stdout: text(r.stdout),
      stderr,
      ...(all !== undefined ? { all } : {}),
      ...(missing ? { missing } : {}),
    });
  } catch (e) {
    // reject:false should make this unreachable; never let it escape anyway.
    return done({ exitCode: null, timedOut, stdout: "", stderr: e instanceof Error ? e.message : String(e) });
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    sweep?.();
    // Spawn failures never emit 'exit'; nothing to sweep without a pid.
    if (pid !== undefined) {
      if (!isWin) killGroupNow(pid);
      untrackGroup(pid);
    }
  }
}

export async function finishResult(task: AgentTask, raw: RawResult): Promise<AgentResult> {
  const base = {
    exitCode: raw.exitCode,
    timedOut: raw.timedOut,
    stdout: raw.stdout,
    stderr: raw.stderr,
    durationMs: raw.durationMs,
  };
  if (raw.timedOut) return { ...base, ok: false, error: `timed out after ${seconds(task.timeoutMs)} s` };
  if (task.signal?.aborted) return { ...base, ok: false, error: "aborted" };
  if (raw.missing) return { ...base, ok: false, error: `${raw.missing} was not found; is it installed and on PATH?`, setup: true };
  if (raw.exitCode !== 0) return { ...base, ok: false, error: `exited with code ${raw.exitCode}` };
  if (task.outputFile) {
    let output = "";
    try {
      output = await readFile(task.outputFile, "utf8");
    } catch {
      // missing file is reported below
    }
    if (output.length === 0) {
      return { ...base, ok: false, error: `exited 0 but wrote no output to ${task.outputFile}` };
    }
    return { ...base, ok: true, output };
  }
  return { ...base, ok: true };
}
