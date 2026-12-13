import { randomInt } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { money } from "../cost/summary.js";
import type { BenchResult } from "./runner.js";

export type ConfigSummary = {
  config: string;
  runs: number;
  passed: number;
  passRate: number;
  /** 95% Wilson interval for the pass rate. */
  interval: [number, number];
  medianRounds: number;
  medianSeconds: number;
  listUsd: number | null;
  cashUsd: number | null;
  listPerSuccess: number | null;
  cashPerSuccess: number | null;
  helperCalls: number;
  /** Calls to the escalation agent, all runs. */
  escalations: number;
  /** Calls nobody could price, `"<role> (<model>)"`; the totals leave them out. */
  unpriced: string[];
  /** Runs a spend cap or a usage limit kept from finishing; `runs` and everything per run leave them out. */
  blocked: number;
};

/** The 95% Wilson score interval for `passed` out of `runs`; the whole range when there are no runs. */
export function wilson(passed: number, runs: number): [number, number] {
  if (runs <= 0) return [0, 1];
  const z = 1.96;
  const p = passed / runs;
  const denom = 1 + (z * z) / runs;
  const center = (p + (z * z) / (2 * runs)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / runs + (z * z) / (4 * runs * runs))) / denom;
  return [Math.max(0, center - half), Math.min(1, center + half)];
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Total of the amounts that were reported; null when no run reported one. */
function known(xs: Array<number | null>): number | null {
  const v = xs.filter((c): c is number => c !== null);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
}

const unique = (xs: string[][]): string[] => [...new Set(xs.flat())];

/** Runs that finished, so they say something about their arm: every run but the blocked ones. */
const finished = (rs: BenchResult[]): BenchResult[] => rs.filter((r) => !r.blocked);

/**
 * One row per config, in the order configs first appear. Blocked runs are counted apart and left out of the runs, the
 * pass rate, the medians and cost per success; the totals keep what they spent. Cost per success is the known total of
 * the finished runs over passes, null when either is missing or zero.
 */
export function summarize(results: BenchResult[]): ConfigSummary[] {
  const byConfig = new Map<string, BenchResult[]>();
  for (const r of results) byConfig.set(r.config, [...(byConfig.get(r.config) ?? []), r]);
  return [...byConfig].map(([config, all]) => {
    const rs = finished(all);
    const passed = rs.filter((r) => r.passed).length;
    const listDone = known(rs.map((r) => r.listUsd));
    const cashDone = known(rs.map((r) => r.cashUsd));
    return {
      config,
      runs: rs.length,
      passed,
      passRate: rs.length ? passed / rs.length : 0,
      interval: wilson(passed, rs.length),
      medianRounds: median(rs.map((r) => r.rounds)),
      medianSeconds: median(rs.map((r) => r.seconds)),
      listUsd: known(all.map((r) => r.listUsd)),
      cashUsd: known(all.map((r) => r.cashUsd)),
      listPerSuccess: listDone !== null && passed > 0 ? listDone / passed : null,
      cashPerSuccess: cashDone !== null && passed > 0 ? cashDone / passed : null,
      helperCalls: all.reduce((a, r) => a + (r.helperCalls ?? 0), 0),
      escalations: all.reduce((a, r) => a + (r.escalations ?? 0), 0),
      unpriced: unique(all.map((r) => r.unpriced ?? [])),
      blocked: all.length - rs.length,
    };
  });
}

const cost = (n: number | null): string => (n === null ? "—" : money(n));
const pct = (n: number): string => `${Math.round(n * 100)}%`;
const num = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const cell = (s: string): string => s.replace(/\|/g, "\\|");

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}

/** Tasks each arm passed that the reference failed, and the reverse. A task is passed when more than half its repeats passed. */
function pairs(results: BenchResult[], arms: string[]): string[] {
  const [ref, ...others] = arms;
  if (!ref || others.length === 0) return [];
  const passedTasks = (arm: string): Map<string, boolean> => {
    const byTask = new Map<string, BenchResult[]>();
    // a task whose every run was blocked has no result, so it is in no pair
    for (const r of finished(results.filter((x) => x.config === arm))) byTask.set(r.task, [...(byTask.get(r.task) ?? []), r]);
    return new Map([...byTask].map(([t, rs]) => [t, rs.filter((r) => r.passed).length * 2 > rs.length]));
  };
  const refPassed = passedTasks(ref);
  const line = (winner: string, loser: string, tasks: string[]): string =>
    `- ${winner} passed ${tasks.length} task${tasks.length === 1 ? "" : "s"} ${loser} failed${tasks.length ? `: ${tasks.join(", ")}` : ""}`;
  return others.flatMap((arm) => {
    const armPassed = passedTasks(arm);
    const shared = [...refPassed.keys()].filter((t) => armPassed.has(t));
    return [
      line(arm, ref, shared.filter((t) => armPassed.get(t) && !refPassed.get(t))),
      line(ref, arm, shared.filter((t) => refPassed.get(t) && !armPassed.get(t))),
    ];
  });
}

export function renderReport(summary: ConfigSummary[], results: BenchResult[]): string {
  const anyBlocked = summary.some((s) => s.blocked > 0);
  const byArm = table(
    ["Arm", "Passed", "Pass rate", "List per success", "Cash per success", ...(anyBlocked ? ["Blocked"] : [])],
    summary.map((s) => [
      s.config, `${s.passed}/${s.runs}`, `${Math.round(s.passRate * 100)}% (${Math.round(s.interval[0] * 100)}–${pct(s.interval[1])})`, cost(s.listPerSuccess), cost(s.cashPerSuccess),
      ...(anyBlocked ? [String(s.blocked)] : []),
    ]),
  );
  const effort = table(
    ["Arm", "Median rounds", "Median seconds", "Total list", "Total cash", "Escalations", "Helper calls"],
    summary.map((s) => [s.config, num(s.medianRounds), num(s.medianSeconds), cost(s.listUsd), cost(s.cashUsd), String(s.escalations), String(s.helperCalls)]),
  );
  const note =
    "The range after each pass rate is a 95% Wilson score interval. Escalations counts calls to the escalation agent; an arm that passes by escalating every time shows it here." +
    (anyBlocked ? " A blocked run was stopped by a spend cap or a usage limit before it finished. It is left out of the pass rate, cost per success and medians, its spend is in the totals, and its reason is under Errors." : "");
  const notPriced = summary.filter((s) => s.unpriced.length).map((s) => `- ${s.config}: ${s.unpriced.join(", ")}`);
  const pair = pairs(results, summary.map((s) => s.config));
  const keys = [...new Set(results.map((r) => `${r.task}\0${r.config}`))];
  const perTask = table(
    ["Task", "Arm", "Passed", "Median rounds", "Median seconds", "List cost", "Cash"],
    keys.map((k) => {
      const [task, config] = k.split("\0") as [string, string];
      const all = results.filter((r) => r.task === task && r.config === config);
      const rs = finished(all);
      return [task, config, `${rs.filter((r) => r.passed).length}/${rs.length}`, num(median(rs.map((r) => r.rounds))), num(median(rs.map((r) => r.seconds))), cost(known(all.map((r) => r.listUsd))), cost(known(all.map((r) => r.cashUsd)))];
    }),
  );
  const errors = results.filter((r) => r.error).map((r) => `- ${r.config} / ${r.task} / ${r.repeat}: ${r.error!.trim().replace(/\s*\r?\n\s*/g, " ")}`);
  return [
    "# Bench report", "", "## By arm", "", byArm, "", effort, "", note,
    ...(notPriced.length ? ["", "Calls that could not be priced, left out of the costs above:", "", ...notPriced] : []),
    ...(pair.length ? ["", "## Pairs", "", `The first arm, ${summary[0]!.config}, is the reference.`, "", ...pair] : []),
    "", "## By task", "", perTask,
    ...(errors.length ? ["", "## Errors", "", ...errors] : []), "",
  ].join("\n");
}

/** Letters A, B, … Z, AA, AB, … for 0, 1, … */
const letter = (n: number): string => {
  let s = "";
  for (let i = n + 1; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
};

/**
 * Writes each task's passing diffs to `<dir>/<task>/<letter>.diff`, lettered in a shuffled order, so a reviewer can judge
 * them without knowing which arm wrote which. `<dir>/key.json` (task, then letter, then arm) is the only place an arm is named.
 * A passing run whose diff can't be read is left out of the folders but returned, and listed in key.json under `missing`.
 * key.json is `{ "tasks": { <task>: { <letter>: <arm> } }, "missing": [...] }`, so no task name can collide with `missing`.
 */
export type MissingDiff = { task: string; arm: string; repeat: number; reason: string };

export async function exportDiffs(results: BenchResult[], dir: string): Promise<MissingDiff[]> {
  await mkdir(dir, { recursive: true });
  const key: Record<string, Record<string, string>> = {};
  const missing: MissingDiff[] = [];
  const tasks = [...new Set(results.map((r) => r.task))];
  for (const task of tasks) {
    const passing: Array<{ arm: string; body: Buffer }> = [];
    for (const r of results.filter((x) => x.task === task && x.passed)) {
      const miss = (reason: string) => missing.push({ task, arm: r.config, repeat: r.repeat, reason });
      if (!r.diffFile) {
        miss("the run has no saved diff");
        continue;
      }
      try {
        passing.push({ arm: r.config, body: await readFile(r.diffFile) });
      } catch (e) {
        miss(`could not read ${r.diffFile}: ${(e as Error).message}`);
      }
    }
    for (let i = passing.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [passing[i], passing[j]] = [passing[j]!, passing[i]!];
    }
    if (passing.length === 0) continue;
    await mkdir(join(dir, task), { recursive: true });
    key[task] = {};
    for (const [n, d] of passing.entries()) {
      await writeFile(join(dir, task, `${letter(n)}.diff`), d.body);
      key[task][letter(n)] = d.arm;
    }
  }
  await writeFile(join(dir, "key.json"), JSON.stringify(missing.length ? { tasks: key, missing } : { tasks: key }, null, 2) + "\n");
  return missing;
}
