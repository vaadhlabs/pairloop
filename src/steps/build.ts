import { readdir, readFile, writeFile } from "node:fs/promises";
import { costFields } from "../cost/log.js";
import { beforeCall, budgetStop, logCall } from "../cost/limits.js";
import { join } from "node:path";
import type { Agent, AgentResult } from "../agents/types.js";
import { DEFAULTS, roleConfig, type RoleName } from "../config/schema.js";
import { type HelperStep, withHelper } from "../helper/wire.js";
import { loadRules } from "../rules/load.js";
import { noteSession, sessionFor, sessionLog } from "../run/sessions.js";
import { type Step } from "../run/store.js";
import { findingPath, ruleSources, type Plan, type StepContext } from "./plan.js";
import { saveOutput } from "./output.js";
import { capDiff, NOTES_HEADING, renderFinding, renderRound, type Finding, type Review } from "./review.js";

const NO_GIT = "Do not commit, push, or run git commands that change history.";

/**
 * One agent step: rules, helper wiring, the role's timeout, saved output and a cost-bearing log entry. The implementer
 * carries its session when it chains; escalation always starts a new one.
 *
 * `prompt` may depend on whether the call resumes the role's session (a resumed call needs less). When such a call
 * found its session gone, it ran in a new one with only the short prompt, so it runs once more there with the full one.
 */
export async function runAgent(
  ctx: StepContext,
  o: { role: RoleName; agent: Agent; step: Step; n: number; promptFile: string; prompt: string | ((resumed: boolean) => string); allowedPaths?: string[]; note?: string },
): Promise<AgentResult> {
  // an escalation call is the current entry's: its model, timeout, auth and cap check
  const rc = roleConfig(ctx.config, o.role, ctx.status.escalation_index ?? 0);
  const role = rc === "none" ? undefined : rc;
  const rules = await loadRules(ruleSources(ctx), o.role, ctx.config.rules.max_tokens);
  if (rules.warning) ctx.log(rules.warning);

  const chainRole = o.role === "escalation" ? undefined : o.role;
  const session = chainRole ? await sessionFor(ctx, chainRole) : undefined;
  const short = typeof o.prompt === "function" && !!session?.resume;
  const textFor = (resumed: boolean) => (typeof o.prompt === "function" ? o.prompt(resumed) : o.prompt);
  const members = ctx.workspace ? ctx.members : undefined;

  const call = async (prompt: string, s: typeof session, note: string | undefined): Promise<AgentResult> => {
    await writeFile(o.promptFile, prompt);
    const cap = await beforeCall(ctx, role, prompt);
    const started = new Date();
    const res = await withHelper(ctx, o.role, o.step as HelperStep, ({ mcpConfigPath, ruleSuffix }) =>
      o.agent.run({
        role: o.role,
        mode: "edit",
        cwd: ctx.root,
        runDir: ctx.runDir,
        promptFile: o.promptFile,
        systemText: ruleSuffix ? `${rules.text}${ruleSuffix}`.trim() : rules.text,
        ...(role?.model ? { model: role.model } : {}),
        timeoutMs: (role?.timeout_s ?? DEFAULTS.role.timeout_s) * 1000,
        ...(ctx.signal ? { signal: ctx.signal } : {}),
        ...(o.allowedPaths ? { allowedPaths: o.allowedPaths } : {}),
        ...(mcpConfigPath ? { mcpConfigPath } : {}),
        ...(members ? { members } : {}),
        ...cap,
        ...(s ? { session: s } : {}),
      }),
    );
    if (chainRole) noteSession(ctx, chainRole, o.step, res);
    const savedTo = await saveOutput(ctx.runDir, o.step, o.n, res);
    await logCall(ctx, {
      role: o.role,
      agent: o.agent.name,
      step: o.step,
      started: started.toISOString(),
      ended: new Date().toISOString(),
      exit: res.exitCode,
      ...costFields(res, role ?? { auth: "login" as const }, ctx.config.prices),
      ...sessionLog(res),
      ...(note ? { note } : {}),
    });
    const capped = await budgetStop(ctx, res);
    if (capped) throw capped;
    return { ...res, savedTo };
  };

  const res = await call(textFor(short), session, o.note);
  if (!short || !chainRole || !res.session?.fellBack || !res.ok) return res;
  // the new session saw only the short prompt, with none of the history it leans on
  ctx.log(`[${o.step}] the new session has none of the earlier work; running the ${o.step} again with the full prompt`);
  return call(textFor(false), await sessionFor(ctx, chainRole), [o.note, "ran again with the full prompt"].filter(Boolean).join("; "));
}

export async function runBuild(ctx: StepContext, plan: Plan): Promise<AgentResult> {
  const agent = ctx.agents.implementer;
  if (!agent) throw new Error("no implementer agent is configured");
  const prompt = [
    "You are the implementer. Make the change below in the project.",
    `## User prompt\n\n${ctx.status.prompt}`,
    `## Plan\n\n${plan.raw}`,
    "Change only what the plan asks.",
    NO_GIT,
  ].join("\n\n") + "\n";
  return runAgent(ctx, {
    role: "implementer",
    agent,
    step: "build",
    n: 1,
    promptFile: join(ctx.runDir, "build-prompt.md"),
    prompt,
    allowedPaths: plan.files,
  });
}

export async function runFix(ctx: StepContext, plan: Plan, review: Review, round: number): Promise<AgentResult> {
  const agent = ctx.agents.implementer;
  if (!agent) throw new Error("no implementer agent is configured");
  const sent: Finding[] = review.findings.filter((f) => f.severity !== "optional");
  const body = (sev: Finding["severity"], title: string): string[] => {
    const list = sent.filter((f) => f.severity === sev);
    return list.length ? [`## ${title}`, list.map(renderFinding).join("\n\n")] : [];
  };
  // a resumed implementer has the prompt and the plan from its build already; a new session needs them
  const prompt = (resumed: boolean) =>
    [
      ...(resumed
        ? ["You are the implementer, continuing in the same session. The reviewer found problems in your change. Fix the findings below."]
        : [
            "You are the implementer. A reviewer found problems in your change. Fix the findings below.",
            `## User prompt\n\n${ctx.status.prompt}`,
            `## Plan\n\n${plan.raw}`,
          ]),
      `# Review round ${round}`,
      ...body("must_fix", "Must fix"),
      ...body("should_fix", "Should fix"),
      "Fix each finding and change nothing else.",
      NO_GIT,
    ].join("\n\n") + "\n";
  const fromFindings = sent.map((f) => findingPath(f.where)).filter((p): p is string => !!p);
  return runAgent(ctx, {
    role: "implementer",
    agent,
    step: "fix",
    n: round,
    promptFile: join(ctx.runDir, `fix-prompt-${round}.md`),
    prompt,
    allowedPaths: [...new Set([...plan.files, ...fromFindings])],
  });
}

/** The newest round-<n>.md in the run directory, if any. */
async function latestRound(runDir: string): Promise<string | undefined> {
  const names = await readdir(runDir).catch(() => [] as string[]);
  const n = Math.max(0, ...names.map((x) => Number(/^round-(\d+)\.md$/.exec(x)?.[1] ?? 0)));
  return n > 0 ? readFile(join(runDir, `round-${n}.md`), "utf8") : undefined;
}

/**
 * What the escalation agent is told about who came before it. The first entry may be told why the implementer's last
 * step came here instead of finishing (`handedOver`: its edits couldn't be applied). A later entry is told which
 * escalation agent tried before it and, when that one failed, why; it is never told about the implementer's edits.
 */
export type EscalationContext = { handedOver?: string } | { before: string; failed?: string };

/** The escalation step; the prompt and the log entry say what `earlier` holds. */
export async function runEscalation(ctx: StepContext, plan: Plan, review: Review | null, diff: string, earlier: EscalationContext = {}): Promise<AgentResult> {
  const agent = ctx.agents.escalation;
  if (!agent) {
    return { ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: 0, error: "no escalation agent" };
  }
  // the notes are the person's, never an implementer's; renderRound puts them last
  const round = review ? ((await latestRound(ctx.runDir)) ?? renderRound(review, 1)).split(`\n\n${NOTES_HEADING}\n`)[0]! : "There is no review yet.";
  const handedOver = "handedOver" in earlier ? earlier.handedOver : undefined;
  const before = "before" in earlier ? earlier : undefined;
  const prompt = [
    "You are the escalation agent. The implementer could not finish this task.",
    `## User prompt\n\n${ctx.status.prompt}`,
    `## Plan\n\n${plan.raw}`,
    `## Latest review\n\n${round.trimEnd()}`,
    ...(handedOver ? [`## Why the implementer stopped\n\nIts edits couldn't be applied, so nothing it wrote in its last step was kept:\n\n${handedOver.trim()}`] : []),
    ...(before
      ? [
          before.failed
            ? `## Who tried before you\n\nEscalation agent ${before.before} tried before you and failed, so what it wrote was set aside and the tree is as it was before it ran:\n\n${before.failed.trim()}`
            : `## Who tried before you\n\nEscalation agent ${before.before} tried before you; the review above is of its change.`,
        ]
      : []),
    `## Diff so far\n\n\`\`\`diff\n${capDiff(diff)}\n\`\`\``,
    "Finish the task; the implementer could not.",
    NO_GIT,
  ].join("\n\n") + "\n";
  // each escalation entry keeps its own prompt and output: escalate-prompt.md for the first, escalate-2-prompt.md after it
  const n = (ctx.status.escalation_index ?? 0) + 1;
  return runAgent(ctx, {
    role: "escalation",
    agent,
    step: "escalate",
    n,
    promptFile: join(ctx.runDir, n === 1 ? "escalate-prompt.md" : `escalate-${n}-prompt.md`),
    prompt,
    ...(handedOver ? { note: "the implementer's edits couldn't be applied" } : before?.failed ? { note: `escalation agent ${before.before} failed before this one` } : {}),
    allowedPaths: [...new Set([...plan.files, ...(review?.findings ?? []).map((f) => findingPath(f.where)).filter((p): p is string => !!p)])],
  });
}
