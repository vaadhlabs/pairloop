import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import type { Agent, AgentTask } from "../../src/agents/types.js";
import type { RoleName } from "../../src/config/schema.js";
import { ACCEPT, PLAN } from "../commands/helpers.js";

export type Hook = (task: AgentTask, role: RoleName, prompt: string) => Promise<void> | void;

/** Stateless agents that several runs can share: plan, write out.txt, accept. `hook` runs first in every call. */
export function agents(hook?: Hook, planStep: FakeStep = { output: PLAN }): Record<RoleName, Agent | null> {
  const make = (role: RoleName, step: FakeStep): Agent => ({
    name: "fake",
    async run(task) {
      await hook?.(task, role, await readFile(join(task.runDir, "prompt.md"), "utf8"));
      return new FakeAgent([step]).run(task);
    },
  });
  return { planner: make("planner", planStep), implementer: make("implementer", { write: { "out.txt": "hello\n" } }), reviewer: make("reviewer", { output: ACCEPT }), escalation: null };
}

export function deferred(): { promise: Promise<void>; resolve(): void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/**
 * Resolves once `n` calls have arrived; each caller waits there. A caller still waiting after `timeoutMs` gets an
 * error saying how many arrived, so a test that never lines up fails as that and not as a later, puzzling assertion.
 */
export function barrier(n: number, timeoutMs = 30_000) {
  let count = 0;
  const all = deferred();
  return {
    reached: false,
    async arrive(this: { reached: boolean }) {
      if (++count >= n) {
        this.reached = true;
        all.resolve();
      }
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`barrier timed out: ${count} of ${n} arrived in ${timeoutMs} ms`)), timeoutMs);
      });
      try {
        await Promise.race([all.promise, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** Waits until `count` returns at least `n`, checking every 20 ms; throws naming `what` after `timeoutMs`. */
export async function until(what: string, count: () => Promise<number>, n: number, timeoutMs = 30_000): Promise<void> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const have = await count();
    if (have >= n) return;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${have} of ${n}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}
