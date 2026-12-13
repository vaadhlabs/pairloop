import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runProcess } from "../agents/process.js";
import { DEFAULTS } from "../config/schema.js";
import { appendLog } from "../run/store.js";
import { testsCouldNotRun } from "./environment.js";
import type { StepContext } from "./plan.js";

export type TestResult = {
  ran: boolean;
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
  timedOut: boolean;
  outputTail: string;
  /** Names of the failing tests, judged on the whole output (the tail may have lost some). */
  failing?: string[];
  /** They failed because they couldn't run (a missing program, package or test script), judged on the whole output. */
  environment?: boolean;
  /** A workspace run's result per member that has a test command, in member order. Single-repo runs have none. */
  members?: MemberTestResult[];
};

/** One member's part of a workspace run's tests; its full output is in `tests-<round>-<name>.txt`. */
export type MemberTestResult = {
  name: string;
  command: string;
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
  timedOut: boolean;
  outputTail: string;
  failing?: string[];
  environment?: boolean;
};

/** Lines of test output kept for the reviewer and for a resumed review. */
export const TAIL_LINES = 200;
const MAX_BUFFER = 50 * 1024 * 1024;
const MAX_LINE_CHARS = 2000;
const MAX_TAIL_CHARS = 400_000;

const stripAnsi = (s: string): string => s.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "");

/** Pass and fail counts from the last recognisable summary in the output. */
export function parseCounts(output: string): { passed: number | null; failed: number | null } {
  const lines = stripAnsi(output).split(/\r?\n/);
  let best: { at: number; passed: number; failed: number } | null = null;
  const take = (at: number, passed: number, failed: number) => {
    if (!best || at >= best.at) best = { at, passed, failed };
  };
  const num = (s: string, word: string): number => Number(new RegExp(`(\\d+)\\s+${word}\\b`).exec(s)?.[1] ?? 0);
  let goOk = 0;
  let goFail = 0;
  let goAt = -1;
  // Summaries printed as separate pass and fail lines: node --test (TAP "# pass N" or spec "ℹ pass N"),
  // bun test (" N pass") and mocha ("  N passing"). A missing fail line means none failed.
  const split = new Map<string, { at: number; passed: number; failed: number }>();
  const note = (family: string, i: number, kind: "passed" | "failed", n: number) => {
    const g = split.get(family) ?? { at: i, passed: 0, failed: 0 };
    g.at = i;
    g[kind] = n;
    split.set(family, g);
  };
  const SPLIT: Array<[string, RegExp, "passed" | "failed"]> = [
    ["node", /^\s*[#ℹ]\s*pass\s+(\d+)\s*$/, "passed"],
    ["node", /^\s*[#ℹ]\s*fail\s+(\d+)\s*$/, "failed"],
    ["bun", /^\s*(\d+)\s+pass\s*$/, "passed"],
    ["bun", /^\s*(\d+)\s+fail\s*$/, "failed"],
    ["mocha", /^\s*(\d+)\s+passing\b/, "passed"],
    ["mocha", /^\s*(\d+)\s+failing\s*$/, "failed"],
  ];

  lines.forEach((line, i) => {
    if (/^\s*Tests:?\s+.*\b\d+\s+(?:passed|failed)\b/.test(line)) take(i, num(line, "passed"), num(line, "failed"));
    else if (/^\s*test result:.*\b\d+\s+passed\b/.test(line)) take(i, num(line, "passed"), num(line, "failed"));
    else if (/^[\s=]*(?:\d+\s+\w+(?:,\s*)?)+\s+in\s+[\d.]+s\b/.test(line) && /\b\d+\s+(?:passed|failed)\b/.test(line)) {
      take(i, num(line, "passed"), num(line, "failed"));
    } else if (/^ok\s+\S/.test(line)) {
      goOk++;
      goAt = i;
    } else if (/^FAIL\s+\S/.test(line)) {
      goFail++;
      goAt = i;
    } else {
      for (const [family, re, kind] of SPLIT) {
        const m = re.exec(line);
        if (m) {
          note(family, i, kind, Number(m[1]));
          break;
        }
      }
    }
  });
  if (goAt >= 0) take(goAt, goOk, goFail);
  for (const g of split.values()) take(g.at, g.passed, g.failed);
  if (!best) return { passed: null, failed: null };
  const b: { passed: number; failed: number } = best;
  return { passed: b.passed, failed: b.failed };
}

/** Last lines of the output, each line and the whole tail bounded in size. */
export function boundedTail(text: string): string {
  const lines = text.split(/\r?\n/).slice(-TAIL_LINES).map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} [line cut]` : l));
  const joined = lines.join("\n");
  return joined.length > MAX_TAIL_CHARS ? `[tail cut]\n${joined.slice(-MAX_TAIL_CHARS)}` : joined;
}

/** The most failing test names kept from one run; a list this long may have left some out. */
export const MAX_FAILING_NAMES = 30;

/** Names of the failing tests in a run's output: vitest/jest, pytest, go and cargo lines; at most 30, each once. */
export function failingTestNames(output: string): string[] {
  const names: string[] = [];
  const add = (raw: string | undefined) => {
    const n = raw?.trim();
    if (n && !names.includes(n) && names.length < MAX_FAILING_NAMES) names.push(n);
  };
  for (const line of stripAnsi(output).split(/\r?\n/)) {
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\s*FAIL\s+(.+?)\s*$/))) add(m[1]);
    else if ((m = line.match(/^\s*(?:✕|×)\s+(.+?)(?:\s+\(\d+\s*ms\))?\s*$/))) add(m[1]);
    else if ((m = line.match(/^\s*FAILED\s+(\S+)/))) add(m[1]);
    else if ((m = line.match(/^\s*--- FAIL:\s+(\S+)/))) add(m[1]);
    else if ((m = line.match(/^\s*test\s+(\S+)\s+\.\.\.\s+FAILED\s*$/))) add(m[1]);
  }
  return names;
}

export type ShellResult = { exitCode: number | null; timedOut: boolean; output: string };

/** Run one command through the shell; the whole process group is killed on timeout or abort. */
export async function runShell(command: string, opts: { cwd: string; timeoutMs: number; signal?: AbortSignal }): Promise<ShellResult> {
  const r = await runProcess([command], {
    cwd: opts.cwd,
    timeoutMs: opts.timeoutMs,
    shell: true,
    all: true,
    maxBuffer: MAX_BUFFER,
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  return { exitCode: r.exitCode, timedOut: r.timedOut, output: r.all ?? r.stdout + r.stderr };
}

const NOT_RUN: TestResult = { ran: false, exitCode: null, passed: null, failed: null, timedOut: false, outputTail: "" };

/** Runs one test command in `cwd`, writes its full output to `file` in the run folder and logs it. */
async function runOne(ctx: StepContext, command: string, cwd: string, file: string, note?: string) {
  const timeoutMs = (ctx.config.tests.timeout_s ?? DEFAULTS.tests.timeout_s) * 1000;
  const started = new Date();
  const { exitCode, timedOut, output } = await runShell(command, { cwd, timeoutMs, ...(ctx.signal ? { signal: ctx.signal } : {}) });

  await writeFile(join(ctx.runDir, file), output);
  const notes = [note, timedOut ? "timed out" : undefined].filter(Boolean).join(", ");
  await appendLog(ctx.runDir, {
    role: "tests",
    agent: "shell",
    step: "test",
    started: started.toISOString(),
    ended: new Date().toISOString(),
    exit: exitCode,
    ...(notes ? { note: notes } : {}),
  });

  const clean = stripAnsi(output).replace(/\r?\n$/, "");
  const { passed, failed } = parseCounts(clean);
  // judged here on the whole output: the tail may have lost the line that says so
  const environment = !timedOut && exitCode !== 0 && testsCouldNotRun(clean, { exitCode, dir: cwd });
  const failing = failingTestNames(clean);
  return { exitCode, passed, failed, timedOut, outputTail: boundedTail(clean), environment, ...(failing.length ? { failing } : {}) };
}

/** A workspace run's members' output for the reviewer: each member's tail under `### <name>`, in member order. */
export function groupedTail(members: ReadonlyArray<{ name: string; outputTail: string }>): string {
  return members.map((m) => `### ${m.name}\n\n${m.outputTail}`).join("\n\n");
}

/** The failing tests' names, each a workspace member's as `member: name`; empty when none were found. */
export function failingNames(t: { failing?: string[] | undefined; members?: Array<{ name: string; failing?: string[] | undefined }> | undefined }): string[] {
  return t.members ? t.members.flatMap((m) => (m.failing ?? []).map((n) => `${m.name}: ${n}`)) : (t.failing ?? []);
}

/**
 * Adds up a workspace run's member results: counts are summed (unknown when any member's is), the exit code is 0
 * only when every member passed, and otherwise the first failing member's.
 */
export function combineTests(members: MemberTestResult[]): TestResult {
  if (members.length === 0) return { ...NOT_RUN };
  const sum = (k: "passed" | "failed") => (members.some((m) => m[k] === null) ? null : members.reduce((n, m) => n + m[k]!, 0));
  const failing = members.find((m) => m.exitCode !== 0);
  return {
    ran: true,
    exitCode: failing ? failing.exitCode : 0,
    passed: sum("passed"),
    failed: sum("failed"),
    timedOut: members.some((m) => m.timedOut),
    outputTail: groupedTail(members),
    members,
  };
}

/** Runs the tests and saves their output as `tests-<round>.txt` (`tests-<round>-<member>.txt`); `note` goes on each log entry. */
export async function runTests(ctx: StepContext, round: number, note?: string): Promise<TestResult> {
  if (ctx.workspace) {
    // each member with a test command runs it in its own tree; a member without one is skipped
    const results: MemberTestResult[] = [];
    for (const m of ctx.members) {
      const command = ctx.workspace.tests[m.name];
      if (!command) continue;
      if (ctx.signal?.aborted) break;
      results.push({ name: m.name, command, ...(await runOne(ctx, command, m.tree, `tests-${round}-${m.name}.txt`, [m.name, note].filter(Boolean).join(", "))) });
    }
    return combineTests(results);
  }

  const command = ctx.config.tests.command;
  if (!command) return { ...NOT_RUN };
  const r = await runOne(ctx, command, ctx.root, `tests-${round}.txt`, note);
  return { ran: true, ...r };
}
