import type { Agent } from "./types.js";

/**
 * What a tool says when the session or chat it was told to resume no longer exists. claude prints "No conversation
 * found with session ID: <id>", so that wording is matched too: the session word comes after "found" there.
 */
export const SESSION_GONE =
  /(session|chat)[^\n]{0,60}(not found|no such|does not exist|unknown|invalid|expired)|no conversation found/i;

/** True when the agent can start, resume and fork sessions (a claude-code or cursor-agent command agent). */
export function supportsSessions(agent: Agent): boolean {
  return !!agent.sessions;
}

/** An id to start a new session with: a UUID for claude, a fresh `create-chat` for cursor-agent. */
export async function newSessionId(agent: Agent, cwd: string): Promise<string> {
  if (!agent.sessions) throw new Error(`${agent.name} does not support sessions`);
  return agent.sessions.newId(cwd);
}
