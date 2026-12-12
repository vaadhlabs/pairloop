import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { AgentTask } from "../agents/types.js";
import type { Config, RoleConfig } from "../config/schema.js";
import { appendLog, LockError, takeLock, type LogEntry } from "../run/store.js";
import type { StepContext } from "../steps/plan.js";
import { isLocalEndpoint } from "../util/local.js";
import { pricesFromConfig } from "./price.js";
import { findPrice } from "./prices.js";
import { money, readRunLog, summarizeCost } from "./summary.js";

/** A call was about to start past a cap on cash. `cap` names the cap that is the tighter one. */
export class SpendCapReached extends Error {
  constructor(public cap: "run" | "day", public spent: number, public limit: number) {
    super(`spend cap reached: ${money(spent)} of the ${money(limit)} ${cap} cap; raise limits.${cap}_usd to continue`);
    this.name = "SpendCapReached";
  }
}

/** The output an endpoint call may ask for when the config doesn't say; the same figure the endpoint client sends. */
const OUTPUT_TOKENS = 16000;

const pad = (n: number) => String(n).padStart(2, "0");
/** The local date as YYYY-MM-DD, the name of a day's ledger. */
const dayName = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

/** The folder that holds `spend/`, `runs/` and the locks: the workspace's state folder, else the project's `.pairloop`. */
export function stateDirOf(ctx: Pick<StepContext, "root" | "project" | "workspace">): string {
  return ctx.workspace?.stateDir ?? join(ctx.project ?? ctx.root, ".pairloop");
}

/** The state folder a run folder sits in (`<state>/runs/<id>`), or null for a folder that isn't a run's. */
export function stateDirOfRun(runDir: string): string | null {
  const runs = dirname(runDir);
  return basename(runs) === "runs" ? dirname(runs) : null;
}

async function readDay(stateDir: string, now: Date): Promise<number> {
  try {
    const v = (JSON.parse(await readFile(join(stateDir, "spend", `${dayName(now)}.json`), "utf8")) as { cash_usd?: unknown }).cash_usd;
    return typeof v === "number" && Number.isFinite(v) ? v : 0;
  } catch {
    return 0;
  }
}

/**
 * Adds cash to today's ledger, `<stateDir>/spend/<YYYY-MM-DD>.json`, and returns the day's new total. Runs of one
 * process (a queue) and of several take turns on `<stateDir>/spend/lock`, so two adds never overwrite each other.
 */
export async function addDaySpend(stateDir: string, usd: number, now: Date = new Date()): Promise<number> {
  const dir = join(stateDir, "spend");
  await mkdir(dir, { recursive: true });
  const deadline = Date.now() + 10_000;
  let release: (() => Promise<void>) | undefined;
  while (!release) {
    try {
      release = await takeLock(join(dir, "lock"), "spend");
    } catch (e) {
      // our own process holds a live lock too, so a held lock is always a wait, never a refusal
      if (!(e instanceof LockError) || Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
    }
  }
  try {
    const total = (await readDay(stateDir, now)) + usd;
    const file = join(dir, `${dayName(now)}.json`);
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify({ cash_usd: total }) + "\n");
    await rename(tmp, file);
    return total;
  } finally {
    await release();
  }
}

type Room = { remaining: number; cap: "run" | "day"; spent: number; limit: number };

/** What is left under the tighter cap, with the cap's own figures; null when no cap is set. */
async function room(config: Config, runDir: string, stateDir: string): Promise<Room | null> {
  const { run_usd, day_usd } = config.limits;
  if (run_usd === undefined && day_usd === undefined) return null;
  const rooms: Room[] = [];
  if (run_usd !== undefined) {
    const spent = summarizeCost(await readRunLog(runDir)).cashUsd ?? 0;
    rooms.push({ remaining: run_usd - spent, cap: "run", spent, limit: run_usd });
  }
  if (day_usd !== undefined) {
    const spent = await readDay(stateDir, new Date());
    rooms.push({ remaining: day_usd - spent, cap: "day", spent, limit: day_usd });
  }
  return rooms.reduce((a, b) => (b.remaining < a.remaining ? b : a));
}

/** Cash left before the run cap or the day cap, whichever is nearer; null when neither is set. */
export async function remainingCash(ctx: Pick<StepContext, "config" | "runDir" | "root" | "project" | "workspace">): Promise<number | null> {
  return (await room(ctx.config, ctx.runDir, stateDirOf(ctx)))?.remaining ?? null;
}

/** Throws SpendCapReached when a run (given by its folders, as `resume` has them before it builds a context) is at a cap. */
export async function assertWithinCaps(config: Config, runDir: string, stateDir: string): Promise<void> {
  const r = await room(config, runDir, stateDir);
  if (r && r.remaining <= 0) throw new SpendCapReached(r.cap, r.spent, r.limit);
}

/** Dollars a call could cost at most: the prompt at the input price plus a full answer at the output price; null when it can't be priced or is free. */
function worstCase(config: Config, rc: Pick<RoleConfig, "endpoint" | "model">, model: string | undefined, promptChars: number): number | null {
  if (!rc.endpoint || !model) return null;
  const overrides = pricesFromConfig(config.prices);
  const own = findPrice(model, overrides, false);
  if (!own && isLocalEndpoint(rc.endpoint)) return null;
  const p = own ?? findPrice(model, overrides);
  return p ? ((promptChars / 4) * p.input + OUTPUT_TOKENS * p.output) / 1_000_000 : null;
}

/**
 * The check before every agent call. Throws SpendCapReached when a cap has no room left, or when an endpoint call
 * could cost more than what is left. Otherwise returns the fields to put in the call's task: `budgetUsd` for a call on
 * an API key under a cap (claude passes it on as --max-budget-usd; other tools can't be stopped mid-call).
 */
export async function beforeCall(
  ctx: Pick<StepContext, "config" | "runDir" | "root" | "project" | "workspace">,
  rc: RoleConfig | undefined,
  prompt: string,
): Promise<Pick<AgentTask, "budgetUsd">> {
  const r = await room(ctx.config, ctx.runDir, stateDirOf(ctx));
  if (!r) return {};
  if (r.remaining <= 0) throw new SpendCapReached(r.cap, r.spent, r.limit);
  const est = rc ? worstCase(ctx.config, rc, rc.model, prompt.length) : null;
  if (est !== null && est > r.remaining) throw new SpendCapReached(r.cap, r.spent, r.limit);
  return rc?.auth === "api_key" ? { budgetUsd: r.remaining } : {};
}

/** Writes a call's log entry, then adds its cash to today's ledger. A ledger that can't be written is said, never fatal. */
export async function logCall(ctx: Pick<StepContext, "root" | "project" | "workspace" | "runDir" | "log">, entry: LogEntry): Promise<void> {
  await appendLog(ctx.runDir, entry);
  if (typeof entry.cash_usd !== "number" || !(entry.cash_usd > 0)) return;
  await addDaySpend(stateDirOf(ctx), entry.cash_usd).catch((e: Error) => ctx.log(`could not add this call to today's spend: ${e.message}`));
}
