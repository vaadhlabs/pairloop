import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResult } from "../agents/types.js";

/** An agent or tool failed (non-zero exit, timeout, missing program, HTTP error). The run ends in error, resumable. */
export class AgentFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentFailure";
  }
}

const REASON_LINES = 5;
const REASON_LINE_CHARS = 300;

/** Saves what an agent printed to `<step>-<n>.out.txt` in the run folder. */
export async function saveOutput(runDir: string, step: string, n: number, res: AgentResult): Promise<void> {
  const parts = [`## stdout\n\n${res.stdout}`, `## stderr\n\n${res.stderr}`];
  if (res.error) parts.push(`## error\n\n${res.error}`);
  await writeFile(join(runDir, `${step}-${n}.out.txt`), parts.join("\n\n") + "\n");
}

/** The failure for status.reason: what went wrong, then the last few lines the agent wrote to stderr. */
export function agentFailure(role: string, res: AgentResult): AgentFailure {
  const head = `${role} failed: ${res.error ?? `exit code ${res.exitCode}`}`;
  const tail = res.stderr
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-REASON_LINES)
    .map((l) => l.slice(0, REASON_LINE_CHARS));
  return new AgentFailure(tail.length ? `${head}\n${tail.join("\n")}` : head);
}
