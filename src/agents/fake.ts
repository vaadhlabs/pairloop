import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Usage } from "../cost/usage.js";
import type { Agent, AgentResult, AgentTask } from "./types.js";

export type FakeStep = {
  write?: Record<string, string>;
  output?: string;
  exitCode?: number;
  delayMs?: number;
  stdout?: string;
  stderr?: string;
  /** what the scripted call reports about its own cost, as a real tool would */
  costUsd?: number;
  usage?: Usage;
  model?: string;
};

/** Scripted agent for tests: each run consumes the next step. */
export class FakeAgent implements Agent {
  readonly name = "fake";
  private i = 0;
  constructor(private readonly script: FakeStep[]) {}

  async run(task: AgentTask): Promise<AgentResult> {
    const start = Date.now();
    const fail = (error: string, exitCode: number | null = null): AgentResult => ({
      ok: false, exitCode, timedOut: false, stdout: "", stderr: "", durationMs: Date.now() - start, error,
    });
    const step = this.script[this.i++];
    if (!step) return fail("fake agent script exhausted");

    if (step.delayMs) {
      const aborted = await sleep(step.delayMs, task.signal);
      if (aborted) return fail("aborted");
    } else if (task.signal?.aborted) {
      return fail("aborted");
    }

    for (const [rel, content] of Object.entries(step.write ?? {})) {
      const p = join(task.cwd, rel);
      await mkdir(dirname(p), { recursive: true });
      await writeFile(p, content);
    }
    if (step.output !== undefined && task.outputFile) {
      await mkdir(dirname(task.outputFile), { recursive: true });
      await writeFile(task.outputFile, step.output);
    }
    const exitCode = step.exitCode ?? 0;
    return {
      ok: exitCode === 0,
      exitCode,
      timedOut: false,
      stdout: step.stdout ?? "",
      stderr: step.stderr ?? "",
      ...(step.output !== undefined ? { output: step.output } : {}),
      durationMs: Date.now() - start,
      ...(step.costUsd !== undefined ? { costUsd: step.costUsd } : {}),
      ...(step.usage ? { usage: step.usage } : {}),
      ...(step.model ? { model: step.model } : {}),
      ...(exitCode === 0 ? {} : { error: `exited with code ${exitCode}` }),
    };
  }
}

/** Resolves true if aborted before the delay ended. */
function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(true);
    const onAbort = () => {
      clearTimeout(t);
      resolve(true);
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(false);
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
