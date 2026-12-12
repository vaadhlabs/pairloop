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
  /** Called as an endpoint's answer streams in: the tokens it has written so far, and whether that is an estimate. */
  onTokens?: (tokens: number, approx: boolean) => void;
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
  error?: string;
  /**
   * The agent answered, but its answer held no edits that could be applied (no blocks, or blocks still refused after
   * the retry): a weak answer, not a broken connection, so another agent may do better. Never set with `ok`.
   */
  unusable?: true;
  /** Where the step saved this result (`<step>-<n>.out.txt`); set by the step, not the agent. */
  savedTo?: string;
};

export interface Agent {
  name: string;
  /** What the progress line calls the agent when that isn't its name (an endpoint shows its model). */
  label?: string;
  /** True when the agent reports the tokens it receives through the task's onTokens. */
  countsTokens?: true;
  run(task: AgentTask): Promise<AgentResult>;
  /** True when the agent is handed the output file's path and writes its answer there itself. */
  writesOutput?(mode: AgentTask["mode"]): boolean;
}
