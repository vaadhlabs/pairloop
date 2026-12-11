import { existsSync } from "node:fs";
import { join } from "node:path";
import { NAME } from "../constants.js";
import type { TestCounts } from "../run/store.js";
import { shownPath } from "../util/shell.js";
import { took } from "../util/time.js";
import { failureCause } from "./output.js";
import type { StepContext } from "./plan.js";
import { runTests, type TestResult } from "./tests.js";

/** The tests ran and didn't pass: a non-zero exit, or a timeout. */
export const testsFailed = (t: Pick<TestCounts, "ran" | "exitCode" | "timedOut">): boolean => t.ran && (t.timedOut || t.exitCode !== 0);

/** What status.json keeps of a test run: the counts, without the output. */
export function testCounts(t: TestResult): TestCounts {
  return {
    ran: t.ran, exitCode: t.exitCode, passed: t.passed, failed: t.failed, timedOut: t.timedOut,
    ...(t.members ? { members: t.members.map(({ outputTail: _tail, ...counts }) => counts) } : {}),
  };
}

/** The test commands a run uses, as its `[test]` line names them; empty when there is nothing to run. */
export function testCommands(ctx: StepContext): string[] {
  const ws = ctx.workspace;
  if (!ws) return ctx.config.tests.command ? [ctx.config.tests.command] : [];
  return ctx.members.flatMap((m) => (ws.tests[m.name] ? [`${m.name}: ${ws.tests[m.name]}`] : []));
}

const one = (t: { exitCode: number | null; timedOut: boolean }) => (t.timedOut ? "timed out" : `exit ${t.exitCode ?? "none"}`);

/**
 * How a test run ended, for the line that closes its `[test]` step: `passed in 12s`, or `failed (exit 1) in 0.7s — see
 * <file>`. A workspace run names each failing member and its file.
 */
export function testOutcome(t: TestResult, ms: number, runDir: string, round: number): string {
  if (!testsFailed(t)) return `passed in ${took(ms)}`;
  if (t.members) {
    const red = t.members.filter((m) => testsFailed({ ran: true, ...m }));
    return `failed in ${took(ms)}: ${red.map((m) => `${m.name} (${one(m)}, see ${shownPath(join(runDir, `tests-${round}-${m.name}.txt`))})`).join(", ")}`;
  }
  const file = shownPath(join(runDir, `tests-${round}.txt`));
  return t.timedOut ? `timed out after ${took(ms)} — see ${file}` : `failed (exit ${t.exitCode ?? "none"}) in ${took(ms)} — see ${file}`;
}

/** Output that says a program or a package isn't there: a shell's "not found", or a JS project without its installs. */
const MISSING = /command not found|: not found\s*$|node_modules missing|Cannot find module|ERR_MODULE_NOT_FOUND|is not recognized as an internal or external command/im;

/** The install command each JS lockfile goes with, in the order they are looked for. */
const LOCKFILES: ReadonlyArray<[file: string, command: string]> = [
  ["pnpm-lock.yaml", "pnpm install"],
  ["yarn.lock", "yarn install"],
  ["package-lock.json", "npm ci"],
];

/** `Install dependencies: <command>` when the output says something isn't installed and `dir` has a JS lockfile. */
export function installHint(output: string, dir: string): string | null {
  if (!MISSING.test(output)) return null;
  const hit = LOCKFILES.find(([file]) => existsSync(join(dir, file)));
  return hit ? `Install dependencies: ${hit[1]}` : null;
}

/** Runs the tests on the unchanged tree as round 0 (`tests-0.txt`), with a line before and after; null when there are none. */
export async function runBaseline(ctx: StepContext): Promise<TestResult | null> {
  const commands = testCommands(ctx);
  if (!commands.length) return null;
  ctx.log(`[test] before any change: ${commands.join("; ")}`);
  const started = Date.now();
  const t = await runTests(ctx, 0, "baseline");
  if (!ctx.signal?.aborted) ctx.log(`[test] before any change: ${testOutcome(t, Date.now() - started, ctx.runDir, 0)}`);
  return t;
}

/** What to tell the person when the tests fail before any change: why, what that means, and what to do. */
export function baselineFailure(ctx: StepContext, t: TestResult): string[] {
  const cause = (command: string, r: { exitCode: number | null; timedOut: boolean; outputTail: string }) =>
    failureCause({
      ok: false, exitCode: r.exitCode, timedOut: r.timedOut, stdout: "", stderr: r.outputTail, durationMs: 0,
      error: r.timedOut ? `\`${command}\` timed out` : `\`${command}\` exited with code ${r.exitCode ?? "none"}`,
    });
  const lines: string[] = [];
  const hints = new Set<string>();
  if (t.members) {
    for (const m of t.members.filter((x) => testsFailed({ ran: true, ...x }))) {
      lines.push(`${m.name}: ${cause(m.command, m)}`);
      const tree = ctx.members.find((x) => x.name === m.name)?.tree;
      const hint = tree ? installHint(m.outputTail, tree) : null;
      if (hint) hints.add(`${hint} (in ${m.name})`);
    }
  } else {
    lines.push(cause(ctx.config.tests.command ?? "", t));
    const hint = installHint(t.outputTail, ctx.root);
    if (hint) hints.add(hint);
  }
  return [
    ...lines,
    `Your tests fail before any change, so ${NAME} can't tell whether its change works.`,
    "Fix that first (for example install dependencies), or narrow tests.command to the part you're changing, or run with --allow-failing-tests.",
    ...hints,
  ];
}
