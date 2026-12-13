import { existsSync } from "node:fs";
import { join } from "node:path";
import { NAME } from "../constants.js";
import type { Status, TestCounts } from "../run/store.js";
import { shownPath } from "../util/shell.js";
import { took } from "../util/time.js";
import { writeFile } from "node:fs/promises";
import { testsCouldNotRun } from "./environment.js";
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
    ...(!t.members && t.environment ? { environment: true as const } : {}),
    ...(!t.members && t.failing?.length ? { failing: t.failing } : {}),
    ...(t.members
      ? { members: t.members.map(({ outputTail: _tail, environment, ...counts }) => ({ ...counts, ...(environment ? { environment: true as const } : {}) })) }
      : {}),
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

export { testsCouldNotRun } from "./environment.js";

/** A result's own say on whether it couldn't run (judged on its whole output when it ran); else its tail is judged. */
const couldNotRun = (x: { environment?: boolean; outputTail: string; exitCode: number | null }): boolean =>
  typeof x.environment === "boolean" ? x.environment : testsCouldNotRun(x.outputTail, { exitCode: x.exitCode });

/**
 * Tests that failed because they couldn't run (a missing program, package or test script) rather than because a test
 * failed. Those stop a new run; ordinary failures carry on, since the prompt may be about them. A workspace run counts
 * when any failing member's output says so.
 */
export function environmentFailure(t: TestResult): boolean {
  if (!testsFailed(t)) return false;
  if (t.members) return t.members.some((m) => testsFailed({ ran: true, ...m }) && couldNotRun(m));
  return couldNotRun(t);
}

/** The tests timed out before any change (any member, in a workspace run): a watch mode or a hang, never a result. */
export const baselineTimedOut = (t: Pick<TestCounts, "ran" | "timedOut">): boolean => t.ran && t.timedOut;

/**
 * The line that ends a run whose tests didn't finish before any change: how long they had, the likely cause, and the
 * two settings that fix it. A workspace run names the members that timed out.
 */
export function timeoutLine(t: TestCounts, timeoutS: number): string {
  const late = (t.members ?? []).filter((m) => m.timedOut).map((m) => m.name);
  const names = late.length > 1 ? `${late.slice(0, -1).join(", ")} and ${late.at(-1)}` : late.join("");
  const fix = late.length ? `${late.length > 1 ? "their" : `${names}'s`} test command` : "tests.command";
  return `Your tests${late.length ? ` in ${names}` : ""} didn't finish within ${timeoutS}s before any change (a watch mode or a hang?). Fix ${fix} (for example add --run, or CI=1), or raise tests.timeout_s.`;
}

/**
 * With --allow-failing-tests, the parts of this round's tests that don't gate it: a workspace member (by name), or the
 * single repo (`""`), whose tests couldn't run before the change and still can't. Once they run (say after an
 * install), they gate like any other tests; a member that ran before the change always gates.
 */
export function stillUntestable(status: Status, tests: TestCounts | undefined): Set<string> {
  const out = new Set<string>();
  const base = status.baseline;
  if (!status.allow_failing_tests || !status.baseline_environment || !base || !tests?.ran) return out;
  const stuck = (x: { exitCode: number | null; timedOut: boolean; environment?: true }) => testsFailed({ ran: true, ...x }) && x.environment === true;
  if (!base.members) {
    if (!tests.members && stuck(base) && stuck(tests)) out.add("");
    return out;
  }
  for (const m of tests.members ?? []) {
    const before = base.members.find((b) => b.name === m.name);
    if (before && stuck(before) && stuck(m)) out.add(m.name);
  }
  return out;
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

/** A lockfile's install that never changes the lockfile, for worktree.setup. */
const FROZEN: Record<string, string> = { "pnpm-lock.yaml": "pnpm install --frozen-lockfile", "yarn.lock": "yarn install --frozen-lockfile", "package-lock.json": "npm ci" };

/**
 * In a run's own worktree, installing by hand is no help: the worktree is new each run. When the output says something
 * isn't installed, the hint is the setting that installs it (or links it) in every worktree.
 */
export function worktreeHint(output: string, dir: string): string | null {
  if (!MISSING.test(output)) return null;
  const hit = LOCKFILES.find(([file]) => existsSync(join(dir, file)));
  return `the worktree has no dependencies installed: set worktree.setup (e.g. ${FROZEN[hit?.[0] ?? "pnpm-lock.yaml"]}) or worktree.link`;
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

/**
 * What to tell the person when the tests can't run before any change: why, and what that means, with an install hint
 * when the output says something isn't installed (in a worktree run, the worktree setting that installs it). The run's
 * last line says what to do next.
 */
export function baselineFailure(ctx: StepContext, t: TestResult): string[] {
  const cause = (command: string, r: { exitCode: number | null; timedOut: boolean; outputTail: string }) =>
    failureCause({
      ok: false, exitCode: r.exitCode, timedOut: r.timedOut, stdout: "", stderr: r.outputTail, durationMs: 0,
      error: r.timedOut ? `\`${command}\` timed out` : `\`${command}\` exited with code ${r.exitCode ?? "none"}`,
    });
  const inTree = ctx.status.worktree !== undefined;
  const hintFor = (output: string, dir: string) => (inTree ? worktreeHint(output, dir) : installHint(output, dir));
  const lines: string[] = [];
  const hints = new Set<string>();
  if (t.members) {
    for (const m of t.members.filter((x) => testsFailed({ ran: true, ...x }))) {
      lines.push(`${m.name}: ${cause(m.command, m)}`);
      const tree = ctx.members.find((x) => x.name === m.name)?.tree;
      const hint = tree ? hintFor(m.outputTail, tree) : null;
      if (hint) hints.add(`${hint} (in ${m.name})`);
    }
  } else {
    lines.push(cause(ctx.config.tests.command ?? "", t));
    const hint = hintFor(t.outputTail, ctx.root);
    if (hint) hints.add(hint);
  }
  return [...lines, `Your tests fail before any change, so ${NAME} can't tell whether its change works.`, ...hints];
}

/**
 * With tests that couldn't run before the change and still can't (--allow-failing-tests; `untestable` from
 * stillUntestable), a must-fix whose check is such a test command can't show the change broke anything, and an
 * implementer can't fix the environment: each one becomes a note for the person instead of starting a fix round.
 * A test command that runs now settles its must-fixes as usual. Rewrites the round's files when it moves any. Returns
 * the review and the findings it moved.
 */
export async function testsFailedBeforeNotes(ctx: StepContext, review: Review, round: number, untestable: ReadonlySet<string>): Promise<{ review: Review; moved: Finding[] }> {
  if (!untestable.size) return { review, moved: [] };
  const ws = ctx.workspace;
  const commands = new Set(
    ws
      ? ctx.members.flatMap((m) => (untestable.has(m.name) && ws.tests[m.name] ? [ws.tests[m.name]!, `${m.name}: ${ws.tests[m.name]}`] : []))
      : [ctx.config.tests.command ?? ""],
  );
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
