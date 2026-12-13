import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { ROLES } from "../config/schema.js";
import type { LogEntry } from "../run/store.js";

/** What a run cost: list price and cash in all, list price per role, and the calls nobody could price. */
export type RunCost = {
  listUsd: number | null;
  cashUsd: number | null;
  byRole: Record<string, number>;
  /** `"<role> (<model>)"` (the agent when no model is known), once each, for calls that couldn't be priced. They add nothing to the sums. */
  unpriced: string[];
  calls: number;
};

const COUNTED = new Set<string>([...ROLES, "helper"]);
const ORDER = [...ROLES, "helper"];
const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * The run's cost from its log entries: those of an agent role or the helper. List price is the sum of every
 * `cost_usd`; cash the sum of every `cash_usd`, null when no entry has one (an old entry has only `cost_usd`).
 * An entry marked `unpriced` is named in `unpriced` and never counted as zero.
 */
export function summarizeCost(entries: readonly LogEntry[]): RunCost {
  let listUsd: number | null = null;
  let cashUsd: number | null = null;
  const byRole: Record<string, number> = {};
  const unpriced: string[] = [];
  let calls = 0;
  for (const e of entries) {
    if (!COUNTED.has(e.role)) continue;
    calls++;
    if (e.priced === "unpriced") {
      const name = `${e.role} (${e.model ?? e.agent})`;
      if (!unpriced.includes(name)) unpriced.push(name);
      continue;
    }
    if (num(e.cost_usd)) {
      listUsd = (listUsd ?? 0) + e.cost_usd;
      byRole[e.role] = (byRole[e.role] ?? 0) + e.cost_usd;
    }
    if (num(e.cash_usd)) cashUsd = (cashUsd ?? 0) + e.cash_usd;
  }
  return { listUsd, cashUsd, byRole, unpriced, calls };
}

/** Two decimals from a cent up, four below that so a cheap call doesn't read as $0.00. */
export function money(n: number): string {
  return `$${n === 0 || n >= 0.01 ? n.toFixed(2) : n.toFixed(4)}`;
}

/** The one cost line of a run: `Cost: $1.23 list price, $0.40 cash (planner $0.60, reviewer $0.63)`, plus what wasn't priced. */
export function costLine(c: RunCost): string {
  const missing = c.unpriced.length ? `not priced: ${c.unpriced.join(", ")}` : "";
  if (c.listUsd === null) return `Cost: not reported${missing ? ` (${missing})` : ""}`;
  let line = `Cost: ${money(c.listUsd)} list price`;
  if (c.cashUsd !== null) line += `, ${money(c.cashUsd)} cash`;
  const roles = [...ORDER, ...Object.keys(c.byRole).filter((r) => !ORDER.includes(r))].filter((r) => r in c.byRole);
  if (roles.length) line += ` (${roles.map((r) => `${r} ${money(c.byRole[r]!)}`).join(", ")})`;
  return missing ? `${line}; ${missing}` : line;
}

/** A run folder's log.jsonl as entries: none when there is no log, and a torn line is skipped. */
export async function readRunLog(runDir: string): Promise<LogEntry[]> {
  let text: string;
  try {
    text = await readFile(join(runDir, "log.jsonl"), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: LogEntry[] = [];
  for (const l of text.split("\n")) {
    if (!l.trim()) continue;
    try {
      out.push(JSON.parse(l) as LogEntry);
    } catch {
      /* a torn line counts for nothing */
    }
  }
  return out;
}

const FINAL = new Set(["accepted", "stopped", "paused", "error", "applied", "discarded"]);

/** The cost saved in status.json, only for a run that ended in a final state; a running or interrupted run's saved figure may predate calls the log has. */
export function recordedCost(s: { state: string; cost?: RunCost }): RunCost | undefined {
  return FINAL.has(s.state) ? s.cost : undefined;
}

/** The cost a finished run recorded, else what its log adds up to (a run from before the cost line has none). */
export async function runCost(runDir: string, recorded?: RunCost): Promise<RunCost> {
  return recorded ?? summarizeCost(await readRunLog(runDir));
}
