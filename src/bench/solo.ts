import { join } from "node:path";
import { resolveAgent } from "../agents/registry.js";
import { missingKeys } from "../config/auth.js";
import { SpendCapReached } from "../cost/limits.js";
import { loadConfig } from "../config/load.js";
import type { LoopOptions } from "../loop/orchestrator.js";
import { RunRefused } from "../run/refused.js";
import { createRun, newRunId, type Status } from "../run/store.js";
import { runAgent } from "../steps/build.js";
import type { StepContext } from "../steps/plan.js";

/** The prompt a solo arm sends: the task, with no plan and nothing else. */
export const soloPrompt = (task: string): string => `You are the implementer. Make this change in the project.\n\n## Task\n\n${task}`;

/**
 * The baseline arm: the config's implementer runs once on the task, with its rules, helper and timeout as in a
 * build, and nothing else does (no planner, reviewer, tests or fix rounds). `tree` holds `.pairloop/config.yaml`;
 * the run folder is `<tree>/.pairloop/runs/solo-<run id>/`. `blocked` says why a spend cap or a usage limit kept
 * the call from finishing. `spendDir` is the folder whose day ledger the call counts against (LoopOptions.spendDir).
 */
export async function runSolo(
  tree: string,
  prompt: string,
  opts: { signal?: AbortSignal; agents?: LoopOptions["agents"]; spendDir?: string } = {},
): Promise<{ exitCode: 0 | 1; runDir: string; error?: string; blocked?: string }> {
  const config = await loadConfig(tree);
  const unset = missingKeys(config, ["implementer"]);
  if (unset.length) throw new RunRefused(unset.join("\n"));
  const agent = opts.agents && "implementer" in opts.agents ? (opts.agents.implementer ?? null) : resolveAgent(config, "implementer");
  const { id, dir } = await createRun(tree, prompt, `solo-${newRunId()}`);
  if (!agent) return { exitCode: 1, runDir: dir, error: "no implementer agent is configured" };
  const now = new Date().toISOString();
  const status: Status = { id, prompt, state: "running", step: "build", round: 0, replans: 0, verdicts: [], snapshots: {}, started_at: now, updated_at: now, base_ref: "" };
  const ctx: StepContext = {
    root: tree,
    members: [{ name: "", repo: tree, tree, links: [] }],
    runDir: dir,
    config,
    status,
    agents: { planner: null, implementer: agent, reviewer: null, escalation: null },
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.spendDir ? { spendDir: opts.spendDir } : {}),
    log: () => {},
  };
  const res = await runAgent(ctx, { role: "implementer", agent, step: "build", n: 1, promptFile: join(dir, "build-prompt.md"), prompt: soloPrompt(prompt) + "\n" }).catch((e) => {
    // a cap refuses the call before it starts; that is this arm's result, not a crash
    if (e instanceof SpendCapReached) return e;
    throw e;
  });
  // a cap or a usage limit kept the arm from finishing: that says nothing about the setup, so it isn't a failure
  if (res instanceof SpendCapReached) return { exitCode: 1, runDir: dir, error: res.message, blocked: res.message };
  if (res.ok) return { exitCode: 0, runDir: dir };
  if (res.limit) return { exitCode: 1, runDir: dir, error: res.limit.message, blocked: `usage limit: ${res.limit.message}` };
  return { exitCode: 1, runDir: dir, error: res.error ?? `the implementer exited ${res.exitCode ?? "without a code"}` };
}
