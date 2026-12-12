import { existsSync } from "node:fs";
import { join } from "node:path";
import { NAME } from "../constants.js";
import type { TestCounts } from "../run/store.js";
import { shownPath } from "../util/shell.js";
import { took } from "../util/time.js";
import { writeFile } from "node:fs/promises";
import { failureCause } from "./output.js";
import type { StepContext } from "./plan.js";
import { renderRound, type Finding, type Review } from "./review.js";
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

/**
 * Output that says the tests couldn't run at all, whatever the code does: a missing program (`sh: vitest: command not
 * found`, `spawn vitest ENOENT`), a missing package (`node_modules missing`, Python's `No module named`), or no test
 * script. A bare `ENOENT` from a test reading a file is left out on purpose: that is the code's business, and may be
 * what the prompt is about.
 */
const ENVIRONMENT: readonly RegExp[] = [
  /^[^\n]*\b(?:sh|bash|zsh|dash|ksh)(?:\.exe)?:[^\n]*\bnot found\b/im,
  /is not recognized as an internal or external command/i,
  /^env: [^\n]*No such file or directory/m,
  /\bspawn(?:Sync)?\b[^\n]*\bENOENT\b/,
  /^npm (?:ERR!|error) (?:code ENOENT|enoent)\b/m,
  /node_modules missing/,
  /\bNo module named\b/,
  /\bModuleNotFoundError\b/,
  /\bMissing script:/i,
  /\bERR_PNPM_NO_SCRIPT\b/,
  /^error Command "[^"]+" not found\.?$/m,
  /Couldn't find a script named/,
];

/**
 * `Cannot find module 'x'` (or `Cannot find package`, as ERR_MODULE_NOT_FOUND words it) naming a package or a path into
 * node_modules. A relative or absolute path of the project's own is a test failure: the prompt may be to write it.
 */
const packageMissing = (output: string): boolean =>
  [...output.matchAll(/Cannot find (?:module|package) ['"`]([^'"`]+)['"`]/g)].some(
    ([, spec]) => !/^(?:\.|\/|\\|file:|[A-Za-z]:[\\/])/.test(spec!) || /[\\/]node_modules[\\/]/.test(spec!),
  );

const environmentOutput = (output: string): boolean => ENVIRONMENT.some((re) => re.test(output)) || packageMissing(output);

/**
 * Tests that failed because they couldn't run (a missing program, package or test script) rather than because a test
 * failed. Those stop a new run; ordinary failures carry on, since the prompt may be about them. A workspace run counts
 * when any failing member's output says so.
 */
export function environmentFailure(t: TestResult): boolean {
  if (!testsFailed(t)) return false;
  if (t.members) return t.members.some((m) => testsFailed({ ran: true, ...m }) && environmentOutput(m.outputTail));
  return environmentOutput(t.outputTail);
}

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

/** `failed (exit 1) in 0.7s`, or a workspace run's `failed in 3.1s: api (exit 1)`. */
function shortOutcome(t: TestResult, ms: number): string {
  if (t.members) return `failed in ${took(ms)}: ${t.members.filter((m) => testsFailed({ ran: true, ...m })).map((m) => `${m.name} (${one(m)})`).join(", ")}`;
  return t.timedOut ? `timed out after ${took(ms)}` : `failed (exit ${t.exitCode ?? "none"}) in ${took(ms)}`;
}

/**
 * Runs the tests on the unchanged tree as round 0 (`tests-0.txt`), with a line before and after; null when there are
 * none. Tests that ran and failed (rather than couldn't run) end with `carrying on`: the prompt may be about them.
 */
export async function runBaseline(ctx: StepContext): Promise<TestResult | null> {
  const commands = testCommands(ctx);
  if (!commands.length) return null;
  ctx.log(`[test] before any change: ${commands.join("; ")}`);
  const started = Date.now();
  const t = await runTests(ctx, 0, "baseline");
  if (!ctx.signal?.aborted) {
    const ms = Date.now() - started;
    const carry = testsFailed(t) && !environmentFailure(t);
    ctx.log(`[test] before any change: ${carry ? `${shortOutcome(t, ms)}; carrying on, since your prompt may be about these failures` : testOutcome(t, ms, ctx.runDir, 0)}`);
  }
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

/**
 * With tests that couldn't run before the change (--allow-failing-tests), a must-fix whose check is the test command
 * can't show the change broke anything, and an implementer can't fix the environment: each one becomes a note for the person instead of
 * starting a fix round. Rewrites the round's files when it moves any. Returns the review and the findings it moved.
 */
export async function testsFailedBeforeNotes(ctx: StepContext, review: Review, round: number): Promise<{ review: Review; moved: Finding[] }> {
  const base = ctx.status.baseline;
  // tests that ran and failed before the change are the implementer's to fix: they still gate, so they stay findings
  if (!base || !testsFailed(base) || !ctx.status.baseline_environment) return { review, moved: [] };
  const ws = ctx.workspace;
  const commands = new Set(ws ? ctx.members.flatMap((m) => (ws.tests[m.name] ? [ws.tests[m.name]!, `${m.name}: ${ws.tests[m.name]}`] : [])) : [ctx.config.tests.command ?? ""]);
  commands.delete("");
  const moved = review.findings.filter((f) => f.severity === "must_fix" && commands.has((f.check ?? "").trim()));
  if (!moved.length) return { review, moved };
  const out: Review = {
    ...review,
    findings: review.findings.filter((f) => !moved.includes(f)),
    notes: [...(review.notes ?? []), ...moved.map((f) => ({ title: f.title, detail: `${f.problem.trim()} The tests already failed before the change, so no fix round was started for this.` }))],
  };
  await writeFile(join(ctx.runDir, `findings-${round}.json`), JSON.stringify(out, null, 2) + "\n");
  await writeFile(join(ctx.runDir, `round-${round}.md`), renderRound(out, round));
  return { review: out, moved };
}
