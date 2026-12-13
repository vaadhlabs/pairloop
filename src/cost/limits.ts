import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { PRESETS } from "../agents/presets.js";
import type { AgentResult, AgentTask } from "../agents/types.js";
import { ROLES, roleConfig, type Config, type RoleConfig, type RoleName } from "../config/schema.js";
import { appendLog, LockError, takeLock, type LogEntry } from "../run/store.js";
import type { StepContext } from "../steps/plan.js";
import { isLocalEndpoint } from "../util/local.js";
import { pricesFromConfig } from "./price.js";
import { findPrice } from "./prices.js";
import { money, readRunLog, summarizeCost } from "./summary.js";

/**
 * A call was about to start past a cap on cash, or claude stopped one at the budget it was given. `cap` names the cap
 * that is the tighter one. `next` is what the refused call could have cost at most, when that is why it was refused.
 */
export class SpendCapReached extends Error {
  constructor(public cap: "run" | "day", public spent: number, public limit: number, next?: number) {
    const could = next === undefined ? "" : `, and the next call could cost up to ${money(next)}`;
    super(`spend cap reached: ${money(spent)} of the ${money(limit)} ${cap} cap${could}; raise limits.${cap}_usd to continue`);
    this.name = "SpendCapReached";
  }
}

/** The output an endpoint call may ask for when the config doesn't say; the same figure the endpoint client sends. */
const OUTPUT_TOKENS = 16000;

const pad = (n: number) => String(n).padStart(2, "0");
/** The local date as YYYY-MM-DD, the name of a day's ledger. */
const dayName = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

type SpendCtx = Pick<StepContext, "root" | "project" | "workspace" | "spendDir">;

/**
 * The folder whose `spend/` holds the day ledger: the one the run was given (a bench run counts against its project's),
 * else the workspace's state folder, else the project's `.pairloop`.
 */
export function spendDirOf(ctx: SpendCtx): string {
  return ctx.spendDir ?? ctx.workspace?.stateDir ?? join(ctx.project ?? ctx.root, ".pairloop");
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
export async function remainingCash(ctx: Pick<StepContext, "config" | "runDir"> & SpendCtx): Promise<number | null> {
  return (await room(ctx.config, ctx.runDir, spendDirOf(ctx)))?.remaining ?? null;
}

/** Today's spend and the day cap when the day cap is set and reached; null otherwise. */
export async function dayCapReached(config: Config, spendDir: string): Promise<{ spent: number; limit: number } | null> {
  const limit = config.limits.day_usd;
  if (limit === undefined) return null;
  const spent = await readDay(spendDir, new Date());
  return spent >= limit ? { spent, limit } : null;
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
  ctx: Pick<StepContext, "config" | "runDir"> & SpendCtx,
  rc: RoleConfig | undefined,
  prompt: string,
): Promise<Pick<AgentTask, "budgetUsd">> {
  const r = await room(ctx.config, ctx.runDir, spendDirOf(ctx));
  if (!r) return {};
  if (r.remaining <= 0) throw new SpendCapReached(r.cap, r.spent, r.limit);
  // the estimate counts the prompt and a full answer, not the files an edit-mode endpoint adds: it is a lower bound there
  const est = rc ? worstCase(ctx.config, rc, rc.model, prompt.length) : null;
  if (est !== null && est > r.remaining) throw new SpendCapReached(r.cap, r.spent, r.limit, est);
  return rc?.auth === "api_key" ? { budgetUsd: r.remaining } : {};
}

/**
 * After a call: when claude stopped it at the --max-budget-usd figure it was given (its reply says
 * `error_max_budget_usd`), the run stops at the cap like a refused call, with the cap's figures as they now stand
 * (the call's cost is already logged). Null for any other result, or when no cap is set any more.
 */
export async function budgetStop(ctx: Pick<StepContext, "config" | "runDir"> & SpendCtx, res: Pick<AgentResult, "budgetStop">): Promise<SpendCapReached | null> {
  if (!res.budgetStop) return null;
  const r = await room(ctx.config, ctx.runDir, spendDirOf(ctx));
  return r ? new SpendCapReached(r.cap, r.spent, r.limit) : null;
}

/** Is the role paid in cash: on an API key, or through an endpoint that isn't on this machine? */
function paysCash(rc: Pick<RoleConfig, "auth" | "endpoint">): boolean {
  return rc.auth === "api_key" || (!!rc.endpoint && !isLocalEndpoint(rc.endpoint));
}

/**
 * Under a cap, the words for a cash role whose calls can't be priced (so they count $0 toward the caps), as doctor
 * and a run's first such call say them; null when no cap is set, the role pays no cash, or its calls can be priced.
 * claude reports what a call cost; any other tool or endpoint needs its model in the price table.
 */
export function unpricedNote(config: Config, role: RoleName): string | null {
  const { run_usd, day_usd } = config.limits;
  if (run_usd === undefined && day_usd === undefined) return null;
  const rc = roleConfig(config, role);
  if (rc === "none" || !paysCash(rc)) return null;
  if (rc.agent && !config.agents[rc.agent] && PRESETS[rc.agent]?.parseCost) return null;
  if (rc.model && findPrice(rc.model, pricesFromConfig(config.prices))) return null;
  return unpricedLine(role, rc.model, rc.agent);
}

const unpricedLine = (role: string, model: string | undefined, agent: string | undefined): string =>
  model
    ? `${role} (${model}) can't be priced, so its calls don't count toward limits; add it under prices:`
    : `${role} (${agent ?? "endpoint"}) can't be priced, so its calls don't count toward limits; set its model and add that under prices:`;

/** Runs (by run folder) and roles (by role and agent, so each escalation entry is told) already told that a call couldn't be priced. */
const toldUnpriced = new Map<string, Set<string>>();

/**
 * Writes a call's log entry, then adds its cash to today's ledger. A ledger that can't be written is said, never fatal.
 * Under a cap, the first cash call of a role that comes back unpriced is said once per run: it counts $0 toward the caps.
 */
type LogCtx = Pick<StepContext, "config" | "runDir" | "log"> & Partial<Pick<StepContext, "status">>;

export async function logCall(ctx: LogCtx & SpendCtx, entry: LogEntry): Promise<void> {
  await appendLog(ctx.runDir, entry);
  if (entry.priced === "unpriced") warnUnpriced(ctx, entry);
  if (typeof entry.cash_usd !== "number" || !(entry.cash_usd > 0)) return;
  await addDaySpend(spendDirOf(ctx), entry.cash_usd).catch((e: Error) => ctx.log(`could not add this call to today's spend: ${e.message}`));
}

function warnUnpriced(ctx: LogCtx, entry: LogEntry): void {
  const { run_usd, day_usd } = ctx.config.limits;
  if (run_usd === undefined && day_usd === undefined) return;
  // an escalation call is the current entry's
  const rc = (ROLES as readonly string[]).includes(entry.role) ? roleConfig(ctx.config, entry.role as RoleName, ctx.status?.escalation_index ?? 0) : "none";
  if (rc === "none" || !paysCash(rc)) return;
  const told = toldUnpriced.get(ctx.runDir) ?? new Set<string>();
  toldUnpriced.set(ctx.runDir, told);
  const who = `${entry.role} ${entry.agent}`;
  if (told.has(who)) return;
  told.add(who);
  ctx.log(`warning: ${unpricedLine(entry.role, entry.model ?? rc.model, rc.agent)}`);
}
