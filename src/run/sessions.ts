import { newSessionId, supportsSessions } from "../agents/session.js";
import type { Agent, AgentResult, AgentTask } from "../agents/types.js";
import type { Config } from "../config/schema.js";
import type { StepContext } from "../steps/plan.js";
import type { LogEntry, Status } from "./store.js";

/** The roles that may keep one session across a run. Escalation always starts a new one. */
export type ChainRole = "planner" | "implementer" | "reviewer";

/** True when the role's mode is chain (its own session setting, else the top-level sessions) and its agent has sessions. */
export function chains(config: Config, role: ChainRole, agent: Agent): boolean {
  const mode = config.roles[role].session ?? config.sessions ?? "fresh";
  return mode === "chain" && supportsSessions(agent);
}

/**
 * The session for the role's next call: undefined when the role doesn't chain, the stored one to resume when there
 * is one, otherwise a new id to start one with. When no new id can be had (cursor-agent's create-chat failed), the
 * call runs without a session rather than failing the step, and the run's log says so.
 */
export async function sessionFor(ctx: StepContext, role: ChainRole, o: { fresh?: boolean } = {}): Promise<AgentTask["session"] | undefined> {
  const agent = ctx.agents[role];
  if (!agent || !chains(ctx.config, role, agent)) return undefined;
  // fresh: a new session even when one is stored (the fresh final review)
  const stored = o.fresh ? undefined : ctx.status.sessions?.[role];
  if (stored) return { id: stored, resume: true };
  try {
    return { id: await newSessionId(agent, ctx.root), resume: false };
  } catch (e) {
    ctx.log(`warning: could not start a session for the ${role} (${e instanceof Error ? e.message : String(e)}); this call starts without one`);
    return undefined;
  }
}

/** True when the config's agent for the role is the claude-code preset, not a template of the user's under that name. */
const claudePreset = (config: Config, role: ChainRole) => config.roles[role].agent === "claude-code" && !("claude-code" in config.agents);

/**
 * Why review.from_planner can't fork the planner's session with this config, or null when it can (or is off). Only
 * claude can fork a session, so both roles must be the claude-code preset, and the planner must keep its session.
 */
export function fromPlannerBlocked(config: Config, planner: Agent | null): string | null {
  if (!config.review.from_planner) return null;
  if (!claudePreset(config, "planner") || !claudePreset(config, "reviewer")) return "only claude-code can fork a session, and it needs claude-code as both the planner and the reviewer";
  if (!planner || !chains(config, "planner", planner)) return "the planner starts a new session every call, so there is no session to fork; set sessions: chain or roles.planner.session: chain";
  return null;
}

/**
 * Why review.mode single_call behaves as agent for this reviewer, or null when it doesn't (or the mode is agent). The
 * reviewer's agent must be able to run with tools off. A hard plan always reviews in agent mode, but that is decided
 * per plan, in the review step.
 */
export function singleCallBlocked(config: Config, reviewer: Agent | null): string | null {
  if (config.review.mode !== "single_call" || !reviewer || reviewer.canDisableTools) return null;
  return `${reviewer.name} can't run without tools, so review.mode single_call behaves as agent`;
}

/**
 * The fork of the planner's session for a review under review.from_planner: the first review of a plan (no review
 * to answer yet) by a reviewer with no session of its own. Undefined when that doesn't apply.
 */
export function plannerFork(ctx: StepContext, firstOfPlan: boolean): AgentTask["session"] | undefined {
  const { config } = ctx;
  if (!config.review.from_planner || !firstOfPlan || ctx.status.sessions?.reviewer) return undefined;
  if (fromPlannerBlocked(config, ctx.agents.planner) !== null) return undefined;
  const from = ctx.status.sessions?.planner;
  return from ? { id: "", resume: false, forkFrom: from } : undefined;
}

/** Keeps the session the call actually used (after a fall-back, the new one) for the role's next call. */
export function recordSession(status: Status, role: ChainRole, res: AgentResult): void {
  if (!res.session?.id) return;
  (status.sessions ??= {})[role] = res.session.id;
}

/** Forgets the roles' sessions, so their next calls start new ones. An emptied sessions entry goes from the status. */
export function dropSessions(status: Status, roles: ChainRole[]): void {
  if (!status.sessions) return;
  for (const r of roles) delete status.sessions[r];
  if (Object.keys(status.sessions).length === 0) delete status.sessions;
}

/** The log entry's session field for a call; nothing when the call had no session. */
export function sessionLog(res: AgentResult): Pick<LogEntry, "session"> {
  if (!res.session) return {};
  return { session: res.session.fellBack ? "fell_back" : res.session.resumed ? "resumed" : "new" };
}

/** What the run's log says about a call's session, after the step's name; null when the call had no session. */
export function sessionLine(res: AgentResult): string | null {
  if (!res.session) return null;
  if (res.session.fellBack) return "the old session was gone; started a new one";
  return res.session.resumed ? "resumed session" : "new session";
}

/**
 * Everything a step does around one call with the role's session: records the session the call used, and says how
 * it used it on the run's log under the step's name.
 */
export function noteSession(ctx: StepContext, role: ChainRole, step: string, res: AgentResult): void {
  recordSession(ctx.status, role, res);
  const line = sessionLine(res);
  if (line) ctx.log(`[${step}] ${line}`);
}
