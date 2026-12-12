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
export async function sessionFor(ctx: StepContext, role: ChainRole): Promise<AgentTask["session"] | undefined> {
  const agent = ctx.agents[role];
  if (!agent || !chains(ctx.config, role, agent)) return undefined;
  const stored = ctx.status.sessions?.[role];
  if (stored) return { id: stored, resume: true };
  try {
    return { id: await newSessionId(agent, ctx.root), resume: false };
  } catch (e) {
    ctx.log(`warning: could not start a session for the ${role} (${e instanceof Error ? e.message : String(e)}); this call starts without one`);
    return undefined;
  }
}

/** Keeps the session the call actually used (after a fall-back, the new one) for the role's next call. */
export function recordSession(status: Status, role: ChainRole, res: AgentResult): void {
  if (!res.session?.id) return;
  (status.sessions ??= {})[role] = res.session.id;
}

/** Forgets the roles' sessions, so their next calls start new ones. An emptied sessions entry goes from the status. */
export function dropSessions(status: Status, roles: Array<"implementer" | "reviewer">): void {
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
