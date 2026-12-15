import type { RoleName } from "../config/schema.js";
import type { Usage } from "../cost/usage.js";

export type AgentTask = {
  role: RoleName;
  mode: "read_only" | "edit";
  cwd: string;
  runDir: string;
  promptFile: string;
  systemText: string;
  outputFile?: string;
  model?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  allowedPaths?: string[];
  /** An MCP config file the agent should load (helper mode). Ignored by agents that can't take one. */
  mcpConfigPath?: string;
  /**
   * Set on every task of a workspace run: its members. `cwd` holds one tree per member, named after it, and is not a
   * repo itself. Paths the agent is given or writes start with the member's name, and only files visible in a member
   * may be read or written.
   */
  members?: ReadonlyArray<{ name: string; tree: string; links?: readonly string[] }>;
  /** Set by the command agent for a workspace run: the Read rules for the folders the agent may read (claude-code passes them as --allowedTools). */
  readRoots?: { rules: string[] };
  /** What this call is, when it isn't the step's plain first try: the progress lines say it after the step's name. */
  progressNote?: string;
  /**
   * The conversation this call belongs to. `resume: false` starts session `id`; `resume: true` continues it;
   * `forkFrom` starts a new session from another's history (claude only), and the new id comes back on the result.
   * Ignored by agents that have no sessions.
   */
  session?: { id: string; resume: boolean; forkFrom?: string };
  /** What the call may still spend in cash. Set only for a call on an API key under a spend cap; claude passes it as --max-budget-usd, other tools ignore it. */
  budgetUsd?: number;
  /** Run with every tool turned off, for a one-call review. Ignored by agents that can't turn tools off. */
  noTools?: true;
  /** Called as an endpoint's answer streams in: the tokens it has written so far, and whether that is an estimate. */
  onTokens?: (tokens: number, approx: boolean) => void;
  /** Called when a tool that streams its session says what it is doing, e.g. "reading lib/table.ts". */
  onActivity?: (what: string) => void;
};

export type AgentResult = {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  output?: string;
  costUsd?: number | null;
  /** Tokens the call used, when the agent can tell. A kind it didn't report is null. */
  usage?: Usage;
  /** The model the call actually used, when known. */
  model?: string;
  durationMs: number;
  /** The session the call actually used. `fellBack`: the one asked for was gone, so the call ran again in a new one. */
  session?: { id: string; resumed: boolean; fellBack?: true };
  error?: string;
  /**
   * The agent answered, but its answer held no edits that could be applied (no blocks, or blocks still refused after
   * the retry): a weak answer, not a broken connection, so another agent may do better. Never set with `ok`.
   */
  unusable?: true;
  /**
   * The call failed because the tool's plan hit its usage limit; `resetsAt` (an ISO time) is when the tool said it
   * resets, when it said. The run pauses at the step instead of ending in error. Never set with `ok`.
   */
  limit?: { message: string; resetsAt?: string };
  /**
   * The tool stopped the call at the spend figure it was given (claude's --max-budget-usd): the run stops at the cap
   * rather than in error. What the call cost is still reported. Never set with `ok`.
   */
  budgetStop?: true;
  /**
   * The call never reached a model because the setup is wrong: the key's variable isn't set, or the program isn't
   * installed. The person fixes that; an escalation list doesn't move past it to the next entry. Never set with `ok`.
   */
  setup?: true;
  /** Where the step saved this result (`<step>-<n>.out.txt`); set by the step, not the agent. */
  savedTo?: string;
};

export interface Agent {
  name: string;
  /** What the progress line calls the agent when that isn't its name (an endpoint shows its model). */
  label?: string;
  /** True when the agent reports the tokens it receives through the task's onTokens. */
  countsTokens?: true;
  /** Present when the agent can start, resume and fork sessions. `newId` makes an id to start one with. */
  sessions?: { newId(cwd: string): Promise<string> };
  /** True when the agent honours a task's `noTools`. */
  canDisableTools?: true;
  run(task: AgentTask): Promise<AgentResult>;
  /** True when the agent is handed the output file's path and writes its answer there itself. */
  writesOutput?(mode: AgentTask["mode"]): boolean;
}
