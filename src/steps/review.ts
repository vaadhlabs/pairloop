import { readFile, writeFile } from "node:fs/promises";
import { costFields } from "../cost/log.js";
import { beforeCall, budgetStop, logCall } from "../cost/limits.js";
import { join } from "node:path";
import { z } from "zod";
import type { AgentResult } from "../agents/types.js";
import { DEFAULTS } from "../config/schema.js";
import { withHelper } from "../helper/wire.js";
import { NAME } from "../constants.js";
import { readablePromptFile } from "../agents/command.js";
import { readMemberFiles, readVisibleFiles, type VisibleFiles } from "../agents/visible.js";
import { loadRules } from "../rules/load.js";
import { strayEntries } from "../run/members.js";
import { chains, dropSessions, noteSession, plannerFork, recordSession, sessionFor, sessionLog } from "../run/sessions.js";
import { checkRulesText } from "./verify.js";
import { agentFailure, keepRejected, saveOutput } from "./output.js";
import { prepareOutput, ruleSources, workspaceText, type Plan, type StepContext } from "./plan.js";
import { failingNames, groupedTail, TAIL_LINES, type TestResult } from "./tests.js";

export type Finding = {
  id: string;
  severity: "must_fix" | "should_fix" | "optional";
  title: string;
  where: string;
  problem: string;
  why: string;
  fix: string;
  check?: string;
  unverified?: boolean;
  verify_note?: string;
};

/** Something for the person rather than the implementer: it was there before the change, or needs what the implementer can't do. */
export type Note = { title: string; detail: string };

/** Every verdict and what it does, as the review prompt says it; the answer is checked against the same words. */
const VERDICTS = {
  accept: "the change does what the prompt asked and nothing must be fixed. Findings that are only should_fix or optional can go with it.",
  fix: "at least one finding is must_fix, and the implementer can fix it. Leave `prompt_issues` and `plan_issues` empty: anything in them turns this into `replan`.",
  escalate: "the plan is right but the work is too hard for this implementer, so another fix round won't get there. The escalation agent takes over.",
  replan: "the plan itself is wrong. Say how in `plan_issues` or `prompt_issues`; the work starts over from a new plan.",
  ask_human: "only a person can settle it, such as a prompt that contradicts itself or a decision that isn't yours. The run stops; put the question in `summary`.",
} as const;
export type Verdict = keyof typeof VERDICTS;
const VERDICT_WORDS = Object.keys(VERDICTS) as [Verdict, ...Verdict[]];

/** One thing the user prompt asks for, and whether the change does it. */
export type Asked = { item: string; status: "done" | "partly" | "not_done"; where: string };

export type Review = {
  /** The user prompt, item by item. Left out by findings files from before 0.2.1 and by a reviewer that skips it. */
  asked?: Asked[];
  verdict: Verdict;
  summary: string;
  prompt_issues: string[];
  plan_issues: string[];
  findings: Finding[];
  /** Never sent to the implementer; printed at the end of the run. Left out by findings files from before 0.1.2. */
  notes?: Note[];
  previous: Array<{ id: string; status: "fixed" | "partly_fixed" | "not_fixed" | "worse" }>;
};

export class ReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewError";
  }
}

const findingSchema = z.object({
  id: z.string().min(1),
  severity: z.enum(["must_fix", "should_fix", "optional"]),
  title: z.string(),
  where: z.string(),
  problem: z.string(),
  why: z.string(),
  fix: z.string(),
  check: z.string().optional(),
  unverified: z.boolean().optional(),
  verify_note: z.string().optional(),
});

const reviewSchema = z.object({
  asked: z.array(z.object({ item: z.string(), status: z.enum(["done", "partly", "not_done"]), where: z.string().default("") })).default([]),
  verdict: z.enum(VERDICT_WORDS),
  summary: z.string(),
  prompt_issues: z.array(z.string()).default([]),
  plan_issues: z.array(z.string()).default([]),
  findings: z.array(findingSchema),
  notes: z.array(z.object({ title: z.string(), detail: z.string().default("") })).default([]),
  previous: z.array(z.object({ id: z.string(), status: z.enum(["fixed", "partly_fixed", "not_fixed", "worse"]) })).default([]),
});

/** A rejection reason short enough for a progress line: the reviewer's text after the schema's prefix, cut at 160. */
export function shortReason(error: string): string {
  const one = error
    .replace(/^the reviewer JSON does not match the schema: /, "")
    .replace(/^the reviewer output is not valid JSON$/, "not valid JSON")
    .replace(/\s+/g, " ")
    .trim();
  return one.length > 160 ? `${one.slice(0, 159)}…` : one;
}

function tryJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

/** Raw JSON, else the first ```json block, else the span from the first { to the last }. */
function extractJson(text: string): unknown {
  const raw = tryJson(text.trim());
  if (raw !== undefined) return raw;
  const fenced = /```json[^\n]*\n([\s\S]*?)```/i.exec(text)?.[1];
  if (fenced !== undefined) {
    const v = tryJson(fenced.trim());
    if (v !== undefined) return v;
  }
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a >= 0 && b > a) {
    const v = tryJson(text.slice(a, b + 1));
    if (v !== undefined) return v;
  }
  throw new ReviewError("the reviewer output is not valid JSON");
}

export function parseReview(text: string): Review {
  const json = extractJson(text);
  const r = reviewSchema.safeParse(json);
  if (!r.success) {
    const why = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new ReviewError(`the reviewer JSON does not match the schema: ${why}`);
  }
  return r.data as Review;
}

/**
 * A reviewer's answer that asks for files instead of giving a verdict: `{ "need_files": ["path", ...] }`. Undefined for
 * anything else, including a verdict that also carries the key.
 */
export function parseNeedFiles(text: string): string[] | undefined {
  let json: unknown;
  try {
    json = extractJson(text);
  } catch {
    return undefined;
  }
  if (!json || typeof json !== "object" || "verdict" in json) return undefined;
  const files = (json as { need_files?: unknown }).need_files;
  // an empty list asks for nothing; it doesn't use up the round's one ask
  if (!Array.isArray(files) || !files.length || !files.every((f) => typeof f === "string" && f.trim())) return undefined;
  return [...new Set(files.map((f: string) => f.trim()))];
}

/** The most files a one-call reviewer is sent for one ask; the rest are named as not shown. */
export const MAX_NEED_FILES = 20;

/** The files a one-call reviewer asked for, as a prompt section: each file shown, then what wasn't and why. */
export function filesSection(r: VisibleFiles, over: string[] = []): string {
  const shown = r.items.filter((i) => i.text !== undefined).map((i) => i.slot);
  const refused = [
    ...r.items.filter((i) => i.text === undefined).map((i) => `- \`${i.path}\`: ${i.reason ?? (i.isNew ? "no such file" : "not shown")}`),
    ...over.map((p) => `- \`${p}\`: over the limit of ${MAX_NEED_FILES} files for one ask`),
  ];
  return [
    "## Files you asked for",
    ...(shown.length ? [shown.join("\n\n")] : []),
    ...(refused.length ? [`Not shown:\n${refused.join("\n")}`] : []),
    "You have asked for files once and can't ask again. Reply with the verdict JSON now, judging from what you have.",
  ].join("\n\n");
}

/** What a one-call reviewer is told about having no tools, and how to ask for a file. */
function singleCallSection(ctx: StepContext): string {
  return (
    "## Files\n\n" +
    "You have no tools and can't read files, so judge from what is above. If the diff isn't enough and you need the " +
    "current text of files, answer once with only `{ \"need_files\": [\"path\", ...] }` instead of the verdict. " +
    `${NAME} sends those files back and you then give the verdict; you get this one turn, so name every file you need. ` +
    (ctx.workspace ? "Start each path with its repo's folder name. " : "Paths are relative to the project root. ") +
    "Files that are ignored by git, under `.pairloop/` or outside the project aren't sent."
  );
}

/** What to check, and how. `single`: the reviewer has no tools, so it can't look anything up. */
function methodText(single: boolean): string {
  return [
    "## How to review",
    "Fill `asked` first: one entry for each bullet or sentence of the user prompt that asks for something. Copy it word for word; a summary drops the part that was missed. Then find every part of it in the diff. Compare the diff with the user prompt, not only with the plan: the plan may have dropped or changed something. " +
      "`done` means done the way the prompt says and in the place it says (the file, template, account or service it names). Done somewhere else or another way is `partly`, even when the plan explains why; say the difference in `where`. " +
      "Anything the prompt itself rules out for this run isn't asked for.",
    "An item that isn't `done` is also a must_fix finding when the implementer can do it. When it can't (the file isn't in the project, or a person has to decide), leave it in `asked` and say in `where`, in one short sentence, what it needs. The person is shown every item that isn't `done`, so don't repeat one in `notes`.",
    "Before you write that the rest of the project does something (\"every other table sets a name\"), " +
      (single ? "make sure the text above shows it." : "search the project first and name a file that shows it in the finding.") +
      " Leave out what you couldn't confirm.",
  ].join("\n\n");
}

const DIFF_CAP = 4000;
const SCHEMA_EXAMPLE = {
  // first, so the reviewer has gone through the prompt before it picks a verdict
  asked: [{ item: "one bullet or sentence of the user prompt, copied word for word", status: "done | partly | not_done", where: "src/file.ts:12, or what is missing" }],
  verdict: "fix",
  summary: "one sentence",
  prompt_issues: ["string"],
  plan_issues: ["string"],
  findings: [
    {
      id: "R<round>.1",
      severity: "must_fix | should_fix | optional",
      title: "short title",
      where: "src/file.ts:12 functionName()",
      problem: "what is wrong",
      why: "what a user would hit",
      fix: "what to change",
      check: "a shell command that fails today",
    },
  ],
  notes: [{ title: "short title", detail: "what the person needs to do, and why" }],
  previous: [{ id: "R<round-1>.1", status: "fixed | partly_fixed | not_fixed | worse" }],
};

const MAX_LINE_CHARS = 2000;
const MAX_DIFF_CHARS = 400_000;

export function capDiff(diff: string): string {
  const lines = diff.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const total = lines.length;
  const kept: string[] = [];
  let chars = 0;
  for (const l of lines.slice(0, DIFF_CAP)) {
    const line = l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} [line cut]` : l;
    if (chars + line.length + 1 > MAX_DIFF_CHARS) break;
    kept.push(line);
    chars += line.length + 1;
  }
  if (kept.length === total) return kept.join("\n");
  return `${kept.join("\n")}\n[diff cut at ${kept.length} of ${total} lines]`;
}

function capTail(tail: string, max = MAX_DIFF_CHARS): string {
  const lines = tail.split("\n").map((l) => (l.length > MAX_LINE_CHARS ? `${l.slice(0, MAX_LINE_CHARS)} [line cut]` : l));
  const joined = lines.join("\n");
  return joined.length > max ? `[tail cut]\n${joined.slice(-max)}` : joined;
}

/** `Failing tests: a, b` (above the output tail), or nothing when no names were found. */
function failingLine(t: TestResult): string {
  const names = failingNames(t);
  return names.length ? `Failing tests: ${names.join(", ")}\n\n` : "";
}

function testSection(t: TestResult, workspace: boolean): string {
  if (!t.ran) return workspace ? "Tests were not run (no member has a test command)." : "Tests were not run (no test command is configured).";
  const counts = `ran: true, passed: ${t.passed ?? "unknown"}, failed: ${t.failed ?? "unknown"}, exit code: ${t.exitCode ?? "none"}, timed out: ${t.timedOut}`;
  if (workspace && t.members) {
    // the totals add up every member's; each member's own line and output follow under its name
    const each = t.members.map((m) => `- ${m.name}: \`${m.command}\`, passed: ${m.passed ?? "unknown"}, failed: ${m.failed ?? "unknown"}, exit code: ${m.exitCode ?? "none"}, timed out: ${m.timedOut}`);
    // each member gets an equal share of the one tail budget, so a long one can't push another out
    const share = Math.floor(MAX_DIFF_CHARS / t.members.length);
    const tails = groupedTail(t.members.map((m) => ({ name: m.name, outputTail: capTail(m.outputTail, share) })));
    return (
      `${counts}\n\n${each.join("\n")}\n\n${failingLine(t)}` +
      `Last ${TAIL_LINES} lines of each member's output, each cut to its last ${share.toLocaleString("en-US")} characters at most:\n\n\`\`\`\n${tails}\n\`\`\``
    );
  }
  return `${counts}\n\n${failingLine(t)}Last ${TAIL_LINES} lines:\n\n\`\`\`\n${capTail(t.outputTail)}\n\`\`\``;
}

/** What the reviewer is told about files at the top of a workspace run's working folder, outside every repo. */
function straySection(strays: string[]): string {
  return (
    "## Files outside every repo\n\n" +
    `These sit at the top of the working folder, outside every repo: ${strays.map((x) => `\`${x}\``).join(", ")}. ` +
    "They are not part of any repo, so no patch carries them and they are lost when the run ends. If the change needs them, they belong inside a repo's folder."
  );
}

/**
 * What the implementer can and can't do, and where the rest goes: the reviewer must not ask a fix round for
 * something only the person can change. With tests that couldn't run before the change, the tests can't settle a
 * must-fix on their own; with tests that ran and failed, they still have to pass before the run is accepted.
 */
function reachSection(files: string[], baseline: TestResult | undefined, environment: boolean): string {
  const list = files.length ? files.map((f) => `- \`${f}\``).join("\n") : "- (the plan lists none)";
  const red = baseline?.ran && (baseline.timedOut || baseline.exitCode !== 0);
  return [
    "## What the implementer can change",
    `The implementer may write the plan's paths below, plus any path inside the project that a finding names in its \`where\`; it can't run commands or install packages:\n\n${list}`,
    "So a must-fix may name any file of the project in `where`, and the implementer may change it. Only what the implementer can't do goes under `notes` for the person, never in `findings` as must-fix: installing packages, the environment, running commands, and paths it is refused (outside the project: absolute, `~` or `..` paths).",
    ...(red && environment
      ? [
          "The tests already failed before the change (above), so failing tests alone don't show the change broke something: a failure that is in both outputs goes in `notes`. A must-fix about a test the change broke needs a `check` that runs that test alone, not the whole test command.",
        ]
      : []),
    ...(red && !environment
      ? [
          "Some tests already failed before the change (above); the prompt may be about them. They ran, so the implementer can make them pass, and the run is only accepted once the test command passes. A failure in both outputs that the change should fix is a must-fix like any other, with the file to change in `where`.",
        ]
      : []),
  ].join("\n\n");
}

export type ReviewInput = {
  plan: Plan;
  /** Everything that changed since the start. */
  diff: string;
  tests: TestResult;
  baseline?: TestResult;
  /** The review this round answers: a fix's or the escalation's. */
  previous?: Review;
  /** What changed since the tree the reviewer last reviewed; a resumed reviewer gets this instead of the whole diff. */
  since?: string;
};

/** A round's review, and whether its answer came from a session that held earlier history (resumed, or forked from the planner's). */
export type ReviewOutcome = { review: Review; carried: boolean };

/**
 * The part of a review prompt that is the same every round of a run (and for the full and the resumed prompt), so
 * a provider's prompt cache can reuse it: the role line, the workspace note, the one-call note, the output example
 * (with `R<round>` placeholders, the round's number is in `roundHead`), the verdicts, how to review and the rules for `check`.
 */
function stablePart(ctx: StepContext, single: boolean): string[] {
  const ws = workspaceText(ctx);
  return [
    "You are the reviewer. Judge the prompt, the plan and the code, and return only JSON in the schema below.",
    ...(ws
      ? [`${ws} A finding's \`where\` starts with the repo's folder name too, and its \`check\` runs in that repo: write the check without a \`<repo>: \` prefix. Only ${NAME}'s own "Tests fail" finding writes its check with that prefix, one line per failing repo, the way acceptance checks are written.`]
      : []),
    ...(single ? [singleCallSection(ctx)] : []),
    `## Output\n\nExample shape:\n\n\`\`\`json\n${JSON.stringify(SCHEMA_EXAMPLE, null, 2)}\n\`\`\`\n\n` +
      `\`verdict\` is exactly one of these words:\n\n${VERDICT_WORDS.map((v) => `- \`${v}\`: ${VERDICTS[v]}`).join("\n")}`,
    methodText(single),
    checkRulesText(ctx.config.verify.allow),
  ];
}

/** The first of the round's own material: this round's finding ids, and where the answer goes. */
function roundHead(round: number, outputFile: string | undefined): string[] {
  const answer = outputFile
    ? `Write one JSON object, nothing else, to ${outputFile}.`
    : "Reply with only the JSON object, nothing else.";
  return [
    `Finding ids must be R${round}.<n>, counting from 1, so this round's ids read R${round}.1, R${round}.2 and so on (R<round>.<n>). In the example, R<round> is ${round} and R<round-1> is ${round - 1}.`,
    answer,
  ];
}

function previousSection(previous: Review): string {
  return (
    `## Previous findings\n\n\`\`\`json\n${JSON.stringify(previous, null, 2)}\n\`\`\`\n\n` +
    "Fill `previous` with a status (fixed, partly_fixed, not_fixed or worse) for each previous finding id."
  );
}

function buildPrompt(ctx: StepContext, round: number, input: ReviewInput, outputFile?: string, strays: string[] = [], single = false): string {
  const parts = [
    ...stablePart(ctx, single),
    `## User prompt\n\n${ctx.status.prompt}`,
    `## Plan\n\n${input.plan.raw}`,
    ...roundHead(round, outputFile),
    `## Diff\n\n\`\`\`diff\n${capDiff(input.diff)}\n\`\`\``,
    `## Test result\n\n${testSection(input.tests, !!ctx.workspace)}`,
    ...(input.baseline ? [`## Tests before the change\n\n${testSection(input.baseline, !!ctx.workspace)}`] : []),
    reachSection(input.plan.files, input.baseline, ctx.status.baseline_environment === true),
    ...(strays.length ? [straySection(strays)] : []),
    ...(input.previous ? [previousSection(input.previous)] : []),
  ];
  return parts.join("\n\n") + "\n";
}

/**
 * The prompt for a reviewer that resumes its own session: it has read the prompt, the plan and the earlier diff, so it
 * gets what changed since its last review, and the full diff only as a file to read if it needs it.
 */
function resumedPrompt(ctx: StepContext, round: number, input: ReviewInput & { since: string }, diffFile: string, outputFile?: string, strays: string[] = [], single = false): string {
  const parts = [
    ...stablePart(ctx, single),
    ...roundHead(round, outputFile),
    `## What changed since your last review\n\n\`\`\`diff\n${capDiff(input.since)}\n\`\`\``,
    // a reviewer with no tools can't open the file
    ...(single ? [] : [`## Full diff\n\nThe full diff since the start is in ${diffFile}; read it if you need it.`]),
    `## Test result\n\n${testSection(input.tests, !!ctx.workspace)}`,
    ...(strays.length ? [straySection(strays)] : []),
    ...(input.previous ? [previousSection(input.previous)] : []),
    [
      single
        ? "Files changed since your last review may differ from what you saw before; ask for the ones you need to see again."
        : "Files changed since your last review may differ from what you read before; read them again before judging them.",
      "Check the whole change for new problems, including ones the fixes introduced, not only your earlier findings.",
    ].join("\n"),
  ];
  return parts.join("\n\n") + "\n";
}

/** Saves the whole diff for a resumed reviewer to read, where it can read it (a copy inside its folder in a worktree run). */
async function savedDiff(ctx: StepContext, round: number, diff: string): Promise<string> {
  const file = join(ctx.runDir, `review-diff-${round}.diff`);
  await writeFile(file, diff);
  return readablePromptFile({ cwd: ctx.root, runDir: ctx.runDir }, file);
}

export async function runReviewer(ctx: StepContext, round: number, input: ReviewInput, o: { fresh?: boolean } = {}): Promise<Review> {
  return (await reviewRound(ctx, round, input, o)).review;
}

/**
 * One review round. A reviewer that resumes its session gets the short prompt (resumedPrompt); if that session turns
 * out to be gone, the call ran in a new one with no history, so it runs once more there with the full prompt.
 * `fresh` is the fresh final review: a new session, the full prompt, and its files named `-final`.
 */
export async function reviewRound(ctx: StepContext, round: number, input: ReviewInput, o: { fresh?: boolean } = {}): Promise<ReviewOutcome> {
  const agent = ctx.agents.reviewer;
  if (!agent) throw new ReviewError("no reviewer agent is configured");
  const rc = ctx.config.roles.reviewer;

  const rules = await loadRules(ruleSources(ctx), "reviewer", ctx.config.rules.max_tokens);
  if (rules.warning) ctx.log(rules.warning);

  const suffix = o.fresh ? "-final" : "";
  const promptFile = join(ctx.runDir, `review-prompt-${round}${suffix}.md`);
  const outputFile = join(ctx.runDir, `findings-${round}${suffix}.json`);
  // in a workspace run, anything an agent left at the top of the working folder is in no repo; the reviewer hears of it
  const strays = ctx.workspace ? await strayEntries(ctx.root, ctx.members) : [];
  // one-call review: no tools. A hard plan, and an agent that can't turn tools off, review as before.
  const single = ctx.config.review.mode === "single_call" && agent.canDisableTools === true && input.plan.difficulty !== "hard";
  const answerTo = !single && agent.writesOutput?.("read_only") ? outputFile : undefined;
  const step = ctx.status.step === "final_review" ? "final review" : "review";

  const fork = o.fresh ? undefined : plannerFork(ctx, !input.previous);
  let session = fork ?? (await sessionFor(ctx, "reviewer", o.fresh ? { fresh: true } : {}));
  // decided before the prompt is built: only a reviewer that resumes its session can do with the short one
  let chained = !!session?.resume && input.since !== undefined;
  let carried = !!session?.resume || !!fork;
  let base = chained ? resumedPrompt(ctx, round, { ...input, since: input.since! }, single ? "" : await savedDiff(ctx, round, input.diff), answerTo, strays, single) : buildPrompt(ctx, round, input, answerTo, strays, single);

  const call = async (text: string, s: typeof session, notes: string[]): Promise<AgentResult> => {
    await writeFile(promptFile, text);
    await prepareOutput(outputFile);
    const cap = await beforeCall(ctx, rc, text);
    const started = new Date();
    const run = ({ mcpConfigPath, ruleSuffix }: { mcpConfigPath?: string; ruleSuffix: string }): Promise<AgentResult> =>
      agent.run({
      role: "reviewer",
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
      ...(single ? { noTools: true as const } : {}),
      ...(notes.length ? { progressNote: notes.join("; ") } : {}),
      ...cap,
      ...(s ? { session: s } : {}),
      });
    // a one-call reviewer has no tools to call a helper with, so none is started for it
    const res: AgentResult = single ? await run({ ruleSuffix: "" }) : await withHelper(ctx, "reviewer", "review", run);
    if (s?.forkFrom) {
      // a reviewer that doesn't chain keeps nothing of the fork for its next call
      if (chains(ctx.config, "reviewer", agent)) recordSession(ctx.status, "reviewer", res);
      if (res.session?.fellBack) {
        // the planner's session is gone: this review ran in a new one with the full prompt, and the planner's next
        // call starts fresh instead of trying the same dead id (as would every resume of this run)
        dropSessions(ctx.status, ["planner"]);
        ctx.log(`[${step}] the planner's session was gone; started a new one`);
      } else ctx.log(`[${step}] started from the planner's session`);
    } else noteSession(ctx, "reviewer", step, res);
    await logCall(ctx, {
      role: "reviewer",
      agent: agent.name,
      step: "review",
      started: started.toISOString(),
      ended: new Date().toISOString(),
      exit: res.exitCode,
      ...costFields(res, rc, ctx.config.prices),
      ...sessionLog(res),
      ...(notes.length ? { note: notes.join("; ") } : {}),
    });
    const saved = await saveOutput(ctx.runDir, `review${suffix}`, round, res);
    const capped = await budgetStop(ctx, res);
    if (capped) throw capped;
    if (!res.ok) throw agentFailure("reviewer", res, saved);
    return res;
  };

  let review: Review | undefined;
  let error: string | undefined;
  // a one-call reviewer's one chance to ask for files: what it was sent, once it has asked
  let files = "";
  let asked = false;
  let followUp = false;
  for (let attempt = 0; attempt < 2 && !review; ) {
    const text = () => `${base}${files ? `\n${files}\n` : ""}${error ? `\nYour last answer was rejected: ${error}\nFix that and write the whole JSON object again.\n` : ""}`;
    const notes = [...(o.fresh ? ["fresh final review"] : []), ...(followUp ? ["sent the files it asked for"] : []), ...(error ? ["re-asked for findings in the right format"] : [])];
    if (error) ctx.log(`[${step}] the answer wasn't in the findings format (${shortReason(error)}); asking once more`);
    if (attempt > 0 || followUp) session = await sessionFor(ctx, "reviewer");
    followUp = false;

    let res = await call(text(), session, notes);
    if (attempt === 0 && !asked && res.session?.fellBack) carried = false;
    if (chained && res.session?.fellBack) {
      // the new session saw only the short prompt, with none of the history it leans on
      ctx.log(`[${step}] the new session has none of the earlier reviews; asking again with the full prompt`);
      chained = false;
      base = buildPrompt(ctx, round, input, answerTo, strays, single);
      res = await call(text(), await sessionFor(ctx, "reviewer"), [...notes, "asked again with the full prompt"]);
    }

    let out: string;
    try {
      out = await readFile(outputFile, "utf8");
    } catch {
      out = res.output ?? "";
    }
    const need = single ? parseNeedFiles(out) : undefined;
    if (need && !asked) {
      asked = true;
      followUp = true;
      error = undefined;
      ctx.log(`[${step}] the reviewer asked for ${need.length} file${need.length === 1 ? "" : "s"}`);
      const used = text().length;
      const wanted = need.slice(0, MAX_NEED_FILES);
      const read = ctx.workspace ? await readMemberFiles(ctx.members, wanted, used) : await readVisibleFiles(ctx.root, wanted, used);
      files = filesSection(read, need.slice(MAX_NEED_FILES));
      continue;
    }
    try {
      if (need) throw new ReviewError("the reviewer asked for files a second time; it may ask once per round. Give the verdict JSON");
      review = parseReview(out);
    } catch (e) {
      if (!(e instanceof ReviewError)) throw e;
      error = e.message;
      attempt++;
      if (attempt < 2) await keepRejected(ctx.runDir, `review${suffix}`, round, out, e.message);
    }
  }

  const final: Review = review ?? {
    verdict: "ask_human",
    summary: "reviewer output unreadable",
    prompt_issues: [],
    plan_issues: [],
    findings: [],
    previous: [],
  };
  if (final.verdict === "fix" && (final.prompt_issues.length > 0 || final.plan_issues.length > 0)) final.verdict = "replan";

  noteUndone(final);

  await writeFile(outputFile, JSON.stringify(final, null, 2) + "\n");
  await writeFile(join(ctx.runDir, `round-${round}${suffix}.md`), renderRound(final, round));
  return { review: final, carried };
}

/**
 * A review that would end the run accepted tells the person about everything the prompt asked for that isn't done, as
 * notes: accepting says the change is good, not that it is all there. With a must-fix the next review says it again.
 */
function noteUndone(r: Review): void {
  if ((r.verdict !== "accept" && r.verdict !== "fix") || r.findings.some((f) => f.severity === "must_fix")) return;
  const undone = (r.asked ?? []).filter((a) => a.status !== "done");
  if (undone.length) r.notes = [...undone.map((a) => ({ title: `${a.status === "partly" ? "Only partly done" : "Not done"}: ${a.item}`, detail: a.where })), ...(r.notes ?? [])];
}

const SECTIONS: Array<[Finding["severity"], string]> = [
  ["must_fix", "Must fix"],
  ["should_fix", "Should fix"],
  ["optional", "Optional"],
];

/** One line: whitespace collapsed. */
function oneLine(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function cell(s: string): string {
  return oneLine(s).replaceAll("|", "\\|");
}

/** A one-line paragraph or bullet text that cannot start a heading, quote, list, fence or ordered item. */
function plain(s: string): string {
  return oneLine(s).replace(/^(?:([#>*+~`-])|(\d+)([.)]))/, (_m, c: string | undefined, d: string | undefined, dot: string | undefined) =>
    c ? `\\${c}` : `${d}\\${dot}`,
  );
}

const FENCE_LINE = /^\s*(?:`{3,}|~{3,})/m;

/**
 * A bullet whose text is kept verbatim. One plain line stays inline. Anything longer goes in a block
 * under the bullet; when it holds a fence line the block is wrapped in a backtick fence longer than any
 * backtick run inside, so fences in the text stay balanced and cannot escape. Otherwise it is an indented block.
 */
function field(label: string, text: string): string {
  const t = text.replace(/\r\n?/g, "\n").replace(/\s+$/, "");
  if (!t.includes("\n") && !FENCE_LINE.test(t)) return `- ${label} ${plain(t)}`;
  const lines = t.split("\n");
  if (!FENCE_LINE.test(t)) return [`- ${label}`, "", ...lines.map((l) => (l ? `      ${l}` : ""))].join("\n");
  const longest = Math.max(0, ...(t.match(/`+/g) ?? []).map((r) => r.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return [`- ${label}`, "", `  ${fence}`, ...lines.map((l) => `  ${l}`), `  ${fence}`].join("\n");
}

function noteFor(f: Finding): string {
  if (f.unverified) return ` (unverified${f.verify_note ? `: ${oneLine(f.verify_note)}` : ""})`;
  return f.verify_note ? ` (${oneLine(f.verify_note)})` : "";
}

/** The heading of a round's notes for the person in round-<n>.md. */
export const NOTES_HEADING = "## Notes for you";

/** A note as one line of plain text: its title, then its detail when it has one. */
export function noteText(n: Note): string {
  const detail = oneLine(n.detail);
  return `${oneLine(n.title)}${detail ? `: ${detail}` : ""}`;
}

export function renderFinding(f: Finding): string {
  return [
    `### ${oneLine(f.id)} ${oneLine(f.title)}${noteFor(f)}`,
    "",
    `- Where: ${plain(f.where)}`,
    field("Problem:", f.problem),
    field("Why it matters:", f.why),
    field("Fix:", f.fix),
    ...(f.check ? [field("Check:", f.check)] : []),
  ].join("\n");
}

export function renderRound(r: Review, round: number): string {
  const out: string[] = [`# Review round ${round}`, plain(r.summary)];
  if (r.previous.length > 0) {
    out.push(["## Previous round", "", "| ID | Status |", "| --- | --- |", ...r.previous.map((p) => `| ${cell(p.id)} | ${cell(p.status)} |`)].join("\n"));
  }
  for (const [sev, title] of SECTIONS) {
    const list = r.findings.filter((f) => f.severity === sev);
    if (list.length === 0 && sev !== "must_fix") continue;
    out.push(`## ${title}`);
    out.push(list.length === 0 ? "None." : list.map(renderFinding).join("\n\n"));
  }
  if (r.prompt_issues.length > 0) out.push(["## Prompt issues", "", ...r.prompt_issues.map((s) => `- ${plain(s)}`)].join("\n"));
  if (r.plan_issues.length > 0) out.push(["## Plan issues", "", ...r.plan_issues.map((s) => `- ${plain(s)}`)].join("\n"));
  // always the last section: the escalation prompt cuts it off
  if (r.notes?.length) out.push([NOTES_HEADING, "", ...r.notes.map((n) => `- ${plain(noteText(n))}`)].join("\n"));
  return out.join("\n\n") + "\n";
}
