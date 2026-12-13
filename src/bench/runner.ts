import { cp, copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { DIR } from "../constants.js";
import { runLoop, type LoopOptions } from "../loop/orchestrator.js";
import { readRunLog, summarizeCost, type RunCost } from "../cost/summary.js";
import { headCommit, patchSince } from "../git/git.js";
import { RUN_ID, type Status } from "../run/store.js";
import { RunRefused } from "../run/refused.js";
import { runShell } from "../steps/tests.js";
import type { BenchTask } from "./tasks.js";
import { runSolo } from "./solo.js";
import { revealHidden, withTaskTree } from "./worktree.js";

export type BenchResult = {
  config: string;
  task: string;
  repeat: number;
  exitCode: 0 | 1 | 3;
  passed: boolean;
  rounds: number;
  seconds: number;
  /** What the run cost at list price, and in cash; null when no log entry reported one. */
  listUsd: number | null;
  cashUsd: number | null;
  /** `"<role> (<model>)"` for calls that couldn't be priced; the two sums above leave them out. */
  unpriced: string[];
  /** Entries the helper server logged for the run. */
  helperCalls: number;
  /** Calls the run made to its escalation agent. */
  escalations: number;
  /** Absolute path of the run's diff against its starting commit, saved under `<benchDir>/diffs/`. Taken before the hidden files go in. */
  diffFile?: string;
  runId: string;
  error?: string;
  /**
   * Why the run couldn't finish for a reason that says nothing about its setup: a spend cap, or a tool's usage limit.
   * Its check isn't run, and the report leaves it out of the pass rate, cost per success and medians.
   */
  blocked?: string;
};

let counter = 0;

/** Why a loop run is blocked: it paused at a tool's usage limit, or stopped at a spend cap. Undefined otherwise. */
function blockedBy(status: Status): string | undefined {
  if (status.state === "paused") return `usage limit: ${status.paused?.message ?? status.reason ?? "the tool's plan ran out"}`;
  if (status.state === "stopped" && status.reason?.startsWith("spend cap reached")) return status.reason;
  return undefined;
}

/** True for a config or task name that could escape the bench folder. */
export const badName = (v: string): boolean => /[\\/]/.test(v) || v.includes("..");

/** From a run's log.jsonl: what it cost and how many entries came from the helper. */
async function runLogStats(runDir: string): Promise<{ cost: RunCost; helperCalls: number; escalations: number }> {
  const entries = await readRunLog(runDir);
  return { cost: summarizeCost(entries), helperCalls: entries.filter((e) => e.role === "helper").length, escalations: entries.filter((e) => e.role === "escalation").length };
}

/**
 * One config x task x repeat: loop, then the task's check, in a throwaway tree (a worktree, or a clone when the task hides files). `benchDir` is
 * `<root>/.pairloop/bench/<bench-id>`; the run folder is kept under `<benchDir>/runs/` after the worktree is gone.
 */
export async function runOne(
  root: string,
  benchDir: string,
  configPath: string,
  task: BenchTask,
  repeat: number,
  opts: { signal?: AbortSignal; agents?: LoopOptions["agents"]; mode?: "loop" | "solo" } = {},
): Promise<BenchResult> {
  const mode = opts.mode ?? "loop";
  const config = (mode === "solo" ? "solo-" : "") + basename(configPath, extname(configPath));
  for (const [what, v] of [["config", config], ["task", task.name]] as const) {
    if (badName(v)) throw new Error(`bench ${what} name ${JSON.stringify(v)} may not contain "/", "\\" or ".."`);
  }
  // every arm's spend goes to the project's day ledger: the tree, and any ledger in it, is thrown away after the run
  const spendDir = join(root, DIR);
  const result: BenchResult = { config, task: task.name, repeat, exitCode: 1, passed: false, rounds: 0, seconds: 0, listUsd: null, cashUsd: null, unpriced: [], helperCalls: 0, escalations: 0, runId: "" };
  const started = Date.now();
  const cleanupErrors: string[] = [];
  try {
    await withTaskTree(
      root,
      join(benchDir, `wt-${++counter}`),
      task,
      async (wt) => {
        const start = await headCommit(wt);
        await mkdir(join(wt, DIR), { recursive: true });
        await copyFile(configPath, join(wt, DIR, "config.yaml"));
        const runsDir = join(wt, DIR, "runs");
        const runDirs = async () => (await readdir(runsDir, { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory() && RUN_ID.test(d.name)).map((d) => d.name);
        const before = new Set(await runDirs());
        let loop: { runId: string } | undefined;
        try {
          const keep = join(benchDir, "runs", config, task.name, String(repeat));
          const shared = { spendDir, ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.agents ? { agents: opts.agents } : {}) };
          if (mode === "solo") {
            const solo = await runSolo(wt, task.prompt, shared);
            loop = { runId: basename(solo.runDir) };
            result.exitCode = solo.exitCode;
            result.runId = loop.runId;
            if (solo.blocked) result.blocked = solo.blocked;
            else if (solo.error) result.error = solo.error;
          } else {
            const done = await runLoop(wt, task.prompt, { worktree: false, ...shared });
            loop = done;
            result.exitCode = done.exitCode;
            result.runId = done.runId;
            result.rounds = done.status.round;
            const why = blockedBy(done.status);
            if (why) result.blocked = why;
          }
          await mkdir(dirname(keep), { recursive: true });
          await cp(join(runsDir, loop.runId), keep, { recursive: true });
        } catch (e) {
          // at the day cap the run is refused before it starts
          if (e instanceof RunRefused && e.why === "cap") result.blocked = e.message;
          else result.error = (e as Error).message;
        } finally {
          // a loop that threw still logged helper calls and spend; the run folder is the only place they are
          const id = loop?.runId ?? (await runDirs()).filter((n) => !before.has(n)).sort().at(-1);
          if (id) {
            const stats = await runLogStats(join(runsDir, id));
            result.listUsd = stats.cost.listUsd;
            result.cashUsd = stats.cost.cashUsd;
            result.unpriced = stats.cost.unpriced;
            result.helperCalls = stats.helperCalls;
            result.escalations = stats.escalations;
          }
        }
        if (opts.signal?.aborted) return;
        // the run's own diff is captured here, before the hidden files go in
        if (start) {
          try {
            const file = join(benchDir, "diffs", config, task.name, `${repeat}.diff`);
            await mkdir(dirname(file), { recursive: true });
            await writeFile(file, await patchSince(wt, start));
            result.diffFile = file;
          } catch (e) {
            result.error = [result.error, `could not save the diff: ${(e as Error).message}`].filter(Boolean).join("; ");
          }
        }
        if (result.blocked) {
          // the work stopped part way for a reason outside the setup: checking it would score the arm on that
          result.error = [result.error, `blocked: ${result.blocked}`].filter(Boolean).join("; ");
          return;
        }
        if (task.hidden) await revealHidden(root, wt, task.hidden);
        const check = await runShell(task.check, { cwd: wt, timeoutMs: task.timeout_s * 1000, ...(opts.signal ? { signal: opts.signal } : {}) });
        result.passed = check.exitCode === 0 && !check.timedOut;
        if (check.timedOut) result.error = [result.error, `check timed out after ${task.timeout_s}s`].filter(Boolean).join("; ");
      },
      { onCleanupError: (e) => cleanupErrors.push(`could not remove worktree: ${e.message}`) },
    );
  } catch (e) {
    result.error = [result.error, (e as Error).message].filter(Boolean).join("; ");
  }
  if (cleanupErrors.length) result.error = [result.error, ...cleanupErrors].filter(Boolean).join("; ");
  result.seconds = (Date.now() - started) / 1000;
  return result;
}
