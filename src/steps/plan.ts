import { rm, readFile, writeFile } from "node:fs/promises";
import { costFields } from "../cost/log.js";
import { beforeCall, budgetStop, logCall } from "../cost/limits.js";
import { join } from "node:path";
import type { Agent, AgentResult } from "../agents/types.js";
import type { Config, RoleName } from "../config/schema.js";
import { DEFAULTS } from "../config/schema.js";
import { DIR } from "../constants.js";
import { withHelper } from "../helper/wire.js";
import { loadRules, singleRepoSources, type RuleSources } from "../rules/load.js";
import { personalRulesDir } from "../rules/personal.js";
import { splitMemberPath, type RunMember } from "../run/members.js";
import { noteSession, sessionFor, sessionLog } from "../run/sessions.js";
import { type Status } from "../run/store.js";
import { agentFailure, keepRejected, saveOutput } from "./output.js";

export type StepContext = {
  /**
   * Where the agents work: the project, or the run's worktree. Tests, checks and snapshots run here too. In a
   * workspace run, the folder holding the member worktrees.
   */
  root: string;
  /** The repos the run works in: one named "" working in `root` for a single-repo run, each member for a workspace run. */
  members: RunMember[];
  /**
   * A workspace run's file and state folder; its rules come from the workspace and every member. `tests` holds each
   * member's test command by name, null for a member with none.
   */
  workspace?: { file: string; stateDir: string; tests: Record<string, string | null> };
  /** The project, when the run works in a worktree: config and rules are read from here. */
  project?: string;
  /** Folders linked into the worktree from the project; left out of every snapshot and diff. */
  links?: readonly string[];
  runDir: string;
  /**
   * The folder whose `spend/` day ledger limits.day_usd counts against, when it isn't the run's state folder: a bench
   * run works in a throwaway tree and counts against its project's.
   */
  spendDir?: string;
  config: Config;
  status: Status;
  agents: Record<RoleName, Agent | null>;
  signal?: AbortSignal;
  log(msg: string): void;
};

export type Plan = {
  goal: string;
  files: string[];
  steps: string[];
  checks: string[];
  difficulty: "easy" | "medium" | "hard";
  /** What the plan says it leaves out or does otherwise than the prompt asks. Empty when it says none or has no such heading. */
  differs?: string[];
  raw: string;
};

export class PlanError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanError";
  }
}

/** Where a step's rules come from: the personal folder, then the workspace's and each member's in a workspace run, or the project's. */
export function ruleSources(ctx: StepContext): RuleSources {
  if (!ctx.workspace) return singleRepoSources(ctx.project ?? ctx.root);
  return {
    personal: personalRulesDir(),
    workspace: join(ctx.workspace.stateDir, "rules"),
    workspaceWithin: ctx.workspace.stateDir,
    repos: ctx.members.map((m) => ({ name: m.name, dir: join(m.repo, DIR, "rules"), within: m.repo })),
  };
}

/** Delete a stale output file so an old one can never pass as new output. */
export async function prepareOutput(path: string): Promise<void> {
  await rm(path, { force: true });
}

const HEADINGS = ["Goal", "Files", "Steps", "Acceptance checks", "Differs from the prompt", "Difficulty"] as const;

function sections(md: string): Map<string, string> {
  const out = new Map<string, string>();
  let current: string | null = null;
  let buf: string[] = [];
  const flush = () => {
    if (current !== null && !out.has(current)) out.set(current, buf.join("\n"));
  };
  for (const line of md.split(/\r?\n/)) {
    const m = /^##\s+(.+?)\s*#*\s*$/.exec(line);
    if (m) {
      flush();
      const name = HEADINGS.find((h) => h.toLowerCase() === m[1]!.toLowerCase());
      current = name ?? null;
      buf = [];
    } else if (current !== null) buf.push(line);
  }
  flush();
  return out;
}

/** The first backticked span of each list item; prose spans after it and non-list lines are ignored. */
function firstSpans(text: string): string[] {
  const found: string[] = [];
  for (const line of text.split("\n")) {
    if (!/^\s*(?:[-*]|\d+\.)\s+/.test(line)) continue;
    const span = /`([^`\n]+)`/.exec(line)?.[1]?.trim();
    if (span) found.push(span);
  }
  return [...new Set(found)];
}

export function isProjectPath(raw: string): boolean {
  const p = raw.replace(/\\/g, "/");
  if (/[\s*?[\]]/.test(p) || p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) return false;
  return p !== "." && !p.split("/").includes("..");
}

/** The path part of a finding's `where`: up to the first `:` or space, forward slashes, project paths only. */
export function findingPath(where: string): string | undefined {
  const head = where.trim().split(/[:\s]/, 1)[0] ?? "";
  const p = head.replace(/\\/g, "/");
  return p && isProjectPath(p) ? p : undefined;
}

/**
 * The section that tells an agent it works across several repos: their folders, how paths start, and the `<repo>: `
 * prefix that says which repo an acceptance check belongs to. Empty for a single-repo run.
 */
export function workspaceText(ctx: StepContext): string {
  if (!ctx.workspace) return "";
  const names = ctx.members.map((m) => `\`${m.name}\``).join(", ");
  const first = ctx.members[0]!.name;
  return (
    "## Repos in this workspace\n\n" +
    `This run works across several repos. The working folder holds one folder per repo: ${names}. ` +
    `Every path starts with the repo's folder name, like \`${first}/src/index.ts\`; a file outside these folders belongs to no repo and is lost. ` +
    "Start an acceptance check with `<repo>: ` to say which repo's folder it runs in, " +
    `like \`${first}: npm test\`. Acceptance checks are not run automatically; the reviewer judges the change against them.`
  );
}

/** The list items of a section, each on its one line, without the bullet or number. */
const listItems = (body: string): string[] =>
  body
    .split("\n")
    .map((l) => /^\s*(?:[-*]|\d+\.)\s+(.*\S)\s*$/.exec(l)?.[1])
    .filter((x): x is string => !!x);

/**
 * A heading stuck to the end of a sentence (`Reading the tests first.## Goal`) is put on its own line: cursor-agent's
 * answer is its messages joined with nothing between them. With a space before it, it is a heading someone mentions.
 */
const GLUED_HEADING = new RegExp(`([^\\s#])(##[ \\t]+(?:${HEADINGS.join("|")})[ \\t]*)$`, "gim");

export function parsePlan(text: string): Plan {
  const md = text.replace(/\r\n/g, "\n").replace(GLUED_HEADING, "$1\n\n$2");
  const s = sections(md);
  const problems: string[] = [];
  const need = (h: (typeof HEADINGS)[number]): string => {
    const body = s.get(h)?.trim() ?? "";
    if (!body) problems.push(s.has(h) ? `## ${h} is empty` : `missing ## ${h}`);
    return body;
  };
  const goal = need("Goal");
  const stepsBody = need("Steps");
  const diffBody = need("Difficulty");

  const steps = listItems(stepsBody);
  if (stepsBody && steps.length === 0) problems.push("## Steps has no list items");

  let difficulty: Plan["difficulty"] | undefined;
  if (diffBody) {
    const d = /\b(easy|medium|hard)\b/i.exec(diffBody)?.[1]?.toLowerCase();
    if (d) difficulty = d as Plan["difficulty"];
    else problems.push("## Difficulty must say easy, medium or hard");
  }
  if (problems.length || !difficulty) throw new PlanError(`Plan is not valid: ${problems.join("; ")}`);

  return {
    goal,
    files: [...new Set(firstSpans(s.get("Files") ?? "").filter(isProjectPath).map((f) => f.replace(/\\/g, "/")))],
    steps,
    checks: firstSpans(s.get("Acceptance checks") ?? ""),
    difficulty,
    differs: listItems(s.get("Differs from the prompt") ?? "").filter((x) => !/^["'`(]*(?:none|nothing)\b[^a-z]*$/i.test(x)),
    raw: md,
  };
}

const PLAN_FORMAT = `Write the plan as markdown with exactly these headings:

## Goal
One or two sentences on what the change achieves.

## Files
The files you expect to change or create, each path in backticks.

## Steps
A list of concrete steps, one list item each.

## Acceptance checks
Shell commands that show the work is done, each in backticks.

## Differs from the prompt
Everything the prompt asks for that this plan leaves out, or does in another place or another way than the prompt says. One list item each, at most 30 words: what the prompt says, then what the plan does instead. Include what you couldn't find and replaced with something else. Leave out choices the prompt left to you and anything it rules out for this run. The person reads this list before the work starts, so put what matters most first; the reasons go under Steps. Write "none" when there is nothing.

## Difficulty
One word: easy, medium or hard.`;

export async function runPlanner(ctx: StepContext, opts: { feedback?: string } = {}): Promise<Plan> {
  const agent = ctx.agents.planner;
  if (!agent) throw new PlanError("no planner agent is configured");
  const rc = ctx.config.roles.planner;

  const rules = await loadRules(ruleSources(ctx), "planner", ctx.config.rules.max_tokens);
  if (rules.warning) ctx.log(rules.warning);

  const promptFile = join(ctx.runDir, "plan-prompt.md");
  const outputFile = join(ctx.runDir, "plan.md");
  // only an agent handed the path can write the file; everyone else answers in the reply
  const answer = agent.writesOutput?.("read_only") ? `Write the plan to ${outputFile}.` : "Reply with the plan as your final answer.";
  const ws = workspaceText(ctx);
  const base =
    `${PLAN_FORMAT}\n\n` +
    (ws ? `${ws}\n\n` : "") +
    `${answer}\n\n` +
    `${ctx.status.prompt}` +
    (opts.feedback ? `\n\nFeedback on the previous plan:\n${opts.feedback}` : "");

  let error: string | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    const text = error ? `${base}\n\nYour last plan was rejected: ${error}\nFix that and write the whole plan again.` : base;
    if (error) ctx.log(`[plan] the plan wasn't in the right format (${error.replace(/^Plan is not valid: /, "")}); asking once more`);
    await writeFile(promptFile, text);
    await prepareOutput(outputFile);

    const session = await sessionFor(ctx, "planner");
    const cap = await beforeCall(ctx, rc, text);
    const started = new Date();
    const res: AgentResult = await withHelper(ctx, "planner", "plan", ({ mcpConfigPath, ruleSuffix }) =>
      agent.run({
      role: "planner",
      mode: "read_only",
      cwd: ctx.root,
      runDir: ctx.runDir,
      promptFile,
      systemText: ruleSuffix ? `${rules.text}${ruleSuffix}`.trim() : rules.text,
      outputFile,
      ...(rc.model ? { model: rc.model } : {}),
      timeoutMs: (rc.timeout_s ?? DEFAULTS.role.timeout_s) * 1000,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.workspace ? { members: ctx.members } : {}),
      ...(mcpConfigPath ? { mcpConfigPath } : {}),
      ...(error ? { progressNote: "re-asked for a plan in the right format" } : {}),
      ...cap,
      ...(session ? { session } : {}),
      }),
    );
    noteSession(ctx, "planner", "plan", res);
    await logCall(ctx, {
      role: "planner",
      agent: agent.name,
      step: "plan",
      started: started.toISOString(),
      ended: new Date().toISOString(),
      exit: res.exitCode,
      ...costFields(res, rc, ctx.config.prices),
      ...sessionLog(res),
      ...(error ? { note: "re-asked for a plan in the right format" } : {}),
    });
    const saved = await saveOutput(ctx.runDir, "plan", 1, res);
    const capped = await budgetStop(ctx, res);
    if (capped) throw capped;
    if (!res.ok) throw agentFailure("planner", res, saved);

    let md: string;
    try {
      md = await readFile(outputFile, "utf8");
    } catch {
      md = res.output ?? "";
    }
    try {
      return parsePlan(md);
    } catch (e) {
      if (!(e instanceof PlanError) || attempt === 1) throw e;
      error = e.message;
      await keepRejected(ctx.runDir, "plan", 1, md, e.message);
    }
  }
  throw new PlanError("unreachable");
}
