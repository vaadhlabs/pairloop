import type { BenchResult } from "./runner.js";

export type ConfigSummary = {
  config: string;
  runs: number;
  passed: number;
  passRate: number;
  medianRounds: number;
  medianSeconds: number;
  costUsd: number | null;
  costPerSuccess: number | null;
  helperCalls: number;
};

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** Total of the costs that were reported; null when no run reported one. */
function knownCost(rs: BenchResult[]): number | null {
  const costs = rs.map((r) => r.costUsd).filter((c): c is number => c !== null);
  return costs.length ? costs.reduce((a, b) => a + b, 0) : null;
}

/** One row per config, in the order configs first appear. Cost per success is total known cost over passes, null when either is missing or zero. */
export function summarize(results: BenchResult[]): ConfigSummary[] {
  const byConfig = new Map<string, BenchResult[]>();
  for (const r of results) byConfig.set(r.config, [...(byConfig.get(r.config) ?? []), r]);
  return [...byConfig].map(([config, rs]) => {
    const passed = rs.filter((r) => r.passed).length;
    const costUsd = knownCost(rs);
    return {
      config,
      runs: rs.length,
      passed,
      passRate: passed / rs.length,
      medianRounds: median(rs.map((r) => r.rounds)),
      medianSeconds: median(rs.map((r) => r.seconds)),
      costUsd,
      costPerSuccess: costUsd !== null && passed > 0 ? costUsd / passed : null,
      helperCalls: rs.reduce((a, r) => a + (r.helperCalls ?? 0), 0),
    };
  });
}

const money = (n: number | null): string => (n === null ? "—" : `$${n.toFixed(n < 1 ? 4 : 2)}`);
/** A cost with a note when helper calls were made, since those are not priced. */
const costCell = (n: number | null, helperCalls: number): string => (n !== null && helperCalls > 0 ? `${money(n)} (excludes helper)` : money(n));
const num = (n: number): string => (Number.isInteger(n) ? String(n) : n.toFixed(1));
const cell = (s: string): string => s.replace(/\|/g, "\\|");

function table(head: string[], rows: string[][]): string {
  return [`| ${head.join(" | ")} |`, `|${head.map(() => " --- ").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
}

export function renderReport(summary: ConfigSummary[], results: BenchResult[]): string {
  const top = table(
    ["Config", "Passed", "Pass rate", "Median rounds", "Median seconds", "Total cost", "Cost per success", "Helper calls"],
    summary.map((s) => [s.config, `${s.passed}/${s.runs}`, `${Math.round(s.passRate * 100)}%`, num(s.medianRounds), num(s.medianSeconds), costCell(s.costUsd, s.helperCalls), costCell(s.costPerSuccess, s.helperCalls), String(s.helperCalls)]),
  );
  const keys = [...new Set(results.map((r) => `${r.task}\0${r.config}`))];
  const perTask = table(
    ["Task", "Config", "Passed", "Median rounds", "Median seconds", "Cost"],
    keys.map((k) => {
      const [task, config] = k.split("\0") as [string, string];
      const rs = results.filter((r) => r.task === task && r.config === config);
      return [task, config, `${rs.filter((r) => r.passed).length}/${rs.length}`, num(median(rs.map((r) => r.rounds))), num(median(rs.map((r) => r.seconds))), costCell(knownCost(rs), rs.reduce((a, r) => a + (r.helperCalls ?? 0), 0))];
    }),
  );
  const errors = results.filter((r) => r.error).map((r) => `- ${r.config} / ${r.task} / ${r.repeat}: ${r.error!.trim().replace(/\s*\r?\n\s*/g, " ")}`);
  return ["# Bench report", "", "## By config", "", top, "", "## By task", "", perTask, ...(errors.length ? ["", "## Errors", "", ...errors] : []), ""].join("\n");
}
