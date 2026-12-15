import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentResult } from "../agents/types.js";

/**
 * An agent or tool failed (non-zero exit, timeout, missing program, HTTP error). The run ends in error, resumable. With
 * `limit`, the tool's plan hit its usage limit and the run pauses instead.
 */
export class AgentFailure extends Error {
  /** The step's saved output (`<step>-<n>.out.txt`), when it was saved. */
  constructor(message: string, readonly outFile?: string, readonly limit?: { role: string; message: string; resetsAt?: string }) {
    super(message);
    this.name = "AgentFailure";
  }
}

const REASON_LINES = 5;
const REASON_LINE_CHARS = 300;
const REASON_CHARS = 500;

/**
 * What went wrong, as the run's log, status.reason and the saved output say it: the agent's error (or its exit code),
 * then, when a program ran, the last few lines it wrote to stderr that aren't already a line of the error (at most five
 * lines and 500 characters). An endpoint's stderr is the whole error body; its error already carries the first line.
 */
export function failureCause(res: AgentResult): string {
  const head = res.error ?? `exited with code ${res.exitCode}`;
  if (res.exitCode === null && !res.timedOut) return head;
  const said = new Set(head.split(/\r?\n/).map((l) => l.trim()));
  const lines = res.stderr.split(/\r?\n/).filter((l) => l.trim() && !said.has(l.trim()));
  const tail: string[] = [];
  let used = 0;
  for (const line of lines.slice(-REASON_LINES).reverse()) {
    const cut = line.slice(0, REASON_LINE_CHARS);
    if (used + cut.length + 1 > REASON_CHARS) break;
    tail.unshift(cut);
    used += cut.length + 1;
  }
  return tail.length ? `${head}\n${tail.join("\n")}` : head;
}

/** Saves an answer that is about to be asked for again, and why, to `<step>-<n>-rejected.txt`: the next answer overwrites the step's own files. */
export async function keepRejected(runDir: string, step: string, n: number, answer: string, why: string): Promise<void> {
  await writeFile(join(runDir, `${step}-${n}-rejected.txt`), `## rejected\n\n${why}\n\n## answer\n\n${answer}\n`);
}

/** Saves what an agent printed to `<step>-<n>.out.txt` in the run folder, and says where. */
export async function saveOutput(runDir: string, step: string, n: number, res: AgentResult): Promise<string> {
  const parts = [`## stdout\n\n${res.stdout}`, `## stderr\n\n${res.stderr}`];
  if (!res.ok) parts.push(`## error\n\n${failureCause(res)}`);
  else if (res.error) parts.push(`## error\n\n${res.error}`);
  const file = join(runDir, `${step}-${n}.out.txt`);
  await writeFile(file, parts.join("\n\n") + "\n");
  return file;
}

/** The failure for status.reason, carrying where the step's output was saved. */
export function agentFailure(role: string, res: AgentResult, outFile: string | undefined = res.savedTo): AgentFailure {
  return new AgentFailure(`${role} failed: ${failureCause(res)}`, outFile, res.limit ? { role, ...res.limit } : undefined);
}
