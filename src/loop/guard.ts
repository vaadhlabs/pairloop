import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RoleName } from "../config/schema.js";
import { NAME } from "../constants.js";
import { describeCommit, diffSince, hasRef, headState, restore, snapshotRef } from "../git/git.js";
import { restoreMembers, snapshotMembers, type RunMember } from "../run/members.js";
import type { Status, Step } from "../run/store.js";
import type { StepContext } from "../steps/plan.js";
import { renderRound, type Finding, type Review } from "../steps/review.js";
import type { TestResult } from "../steps/tests.js";
import { verifyFindings } from "../steps/verify.js";

/** Stops the run for the human. `resumeAt` is where `resume` picks up; by default the step that stopped. */
export class Stop extends Error {
  constructor(message: string, readonly resumeAt?: Step) {
    super(message);
    this.name = "Stop";
  }
}

/** The run's abort signal fired; the run is saved as interrupted. */
export class Aborted extends Error {
  constructor() {
    super("aborted");
    this.name = "Aborted";
  }
}

/**
 * Where a run works when it isn't the project itself: its links stay out of snapshots, and commit hints name the
 * worktree, or the member whose worktree it is.
 */
export type TreeOpts = { links?: readonly string[]; worktree?: boolean; member?: string };

/**
 * Runs a read-only step; if it changed files in any member, puts them back and stops the run. A commit stops it too.
 * `onRestored` runs once the files are back, before the stop: the role's session remembers edits that are gone.
 */
export async function readOnly<T>(
  members: readonly RunMember[],
  runId: string,
  role: RoleName,
  fn: () => Promise<T>,
  heads: ReadonlyArray<Status["head"]>,
  tree: TreeOpts = {},
  onRestored?: () => void,
): Promise<T> {
  const guard = await snapshotMembers(members, runId, "guard");
  let result: T | undefined;
  let error: unknown;
  try {
    result = await fn();
  } catch (e) {
    error = e;
  }
  const changed: RunMember[] = [];
  for (const m of members) if ((await diffSince(m.tree, guard[m.name]!, m.links)) !== "") changed.push(m);
  if (changed.length) {
    await restoreMembers(changed, guard);
    onRestored?.();
    const where = changed.every((m) => m.name !== "") ? ` (in ${changed.map((m) => m.name).join(", ")})` : "";
    throw new Stop(`${role} changed files in a read-only step${where}`);
  }
  await assertMembersUnmoved(members, heads, role, tree);
  if (error !== undefined) throw error;
  return result as T;
}

/** assertNoCommit in every member's tree; `heads` is in member order. */
export async function assertMembersUnmoved(members: readonly RunMember[], heads: ReadonlyArray<Status["head"]>, role: RoleName, tree: TreeOpts = {}): Promise<void> {
  for (const [i, m] of members.entries()) {
    await assertNoCommit(m.tree, heads[i], role, { ...tree, links: m.links, ...(m.name !== "" ? { member: m.name } : {}) });
  }
}

/** verifyFindings, putting back the tree its checks started from when the run is aborted mid-check. */
export async function verifyOrRestore(ctx: StepContext, review: Review, round: number): Promise<Review> {
  try {
    return await verifyFindings(ctx, review, round);
  } catch (e) {
    if (!ctx.signal?.aborted && !(e instanceof Error && e.message === "aborted")) throw e;
    const v = snapshotRef(ctx.status.id, `verify-${round}`);
    for (const m of ctx.members) if (await hasRef(m.tree, v)) await restore(m.tree, v, m.links);
    throw new Aborted();
  }
}

const RED_TAIL = 40;
/** Longest line kept from test output in the finding, as in the reviewer's tail. */
const RED_LINE_CHARS = 2000;
/**
 * The most a workspace run's "Tests fail" problem text holds, all failing members together: the bound of one
 * project's tail (RED_TAIL lines of RED_LINE_CHARS), so many failing members can't crowd file text out of a prompt.
 */
export const RED_BUDGET = RED_TAIL * RED_LINE_CHARS;

/**
 * The last `lines` lines of `text`, each cut to RED_LINE_CHARS, and the whole no longer than `chars`: earlier lines
 * go first, and a last line still too long keeps its end.
 */
function boundedLines(text: string, lines: number, chars: number): string {
  const CUT = " [line cut]";
  const kept = text
    .trim()
    .split("\n")
    .slice(-lines)
    .map((l) => (l.length > RED_LINE_CHARS ? `${l.slice(0, RED_LINE_CHARS - CUT.length)}${CUT}` : l));
  while (kept.length > 1 && kept.join("\n").length > chars) kept.shift();
  const out = kept.join("\n");
  if (out.length <= chars) return out;
  return chars > CUT.length ? `[cut]${out.slice(-(chars - 5))}` : "";
}

/**
 * The loop never accepts while the configured tests fail. An accept, or a fix with no must-fix left, becomes a
 * fix with one synthetic must-fix whose check is the test command; the round's files are rewritten to match. In a
 * workspace run it names the failing members, and its check is each one's command as `<member>: <command>`.
 * Returns the review unchanged when the tests pass, didn't run, or the verdict is something else.
 */
export async function requireGreenTests(ctx: StepContext, review: Review, tests: TestResult, round: number): Promise<Review> {
  const command = ctx.config.tests.command;
  if (!(ctx.workspace ? tests.members : command) || !tests.ran || tests.exitCode === 0) return review;
  const wouldAccept = review.verdict === "accept" || (review.verdict === "fix" && !review.findings.some((f) => f.severity === "must_fix"));
  if (!wouldAccept) return review;
  const outcome = (t: { timedOut: boolean; exitCode: number | null }) => (t.timedOut ? "timed out" : `failed (exit code ${t.exitCode ?? "none"})`);
  const lastLines = (text: string) => {
    const tail = text.split("\n").slice(-RED_TAIL).join("\n").trim();
    return tail ? `\n\nLast lines of the output:\n\n${tail}` : "";
  };
  let problem: string;
  let fix: string;
  let check: string;
  if (ctx.workspace && tests.members) {
    // name each failing member; its check is that member's own test command, run in it
    const red = tests.members.filter((m) => m.exitCode !== 0);
    const names = red.map((m) => m.name);
    const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join("");
    // one budget for every failing member's output together, split evenly in lines and characters
    const LAST = "\n\nLast lines of the output:\n\n";
    const heads = red.map((m) => `### ${m.name}\n\n\`${m.command}\` ${outcome(m)}.`);
    const fixed = `Tests fail in ${list}.`.length + heads.reduce((n, h) => n + 2 + h.length + LAST.length, 0);
    const chars = Math.max(0, Math.floor((RED_BUDGET - fixed) / red.length));
    const lines = Math.max(1, Math.floor(RED_TAIL / red.length));
    problem = [
      `Tests fail in ${list}.`,
      ...red.map((m, i) => {
        const tail = boundedLines(m.outputTail, lines, chars);
        return `${heads[i]}${tail ? `${LAST}${tail}` : ""}`;
      }),
    ].join("\n\n");
    fix =
      `Make each failing member's tests pass: ${red.map((m) => `\`${m.command}\` in ${m.name}`).join(", ")}. ` +
      `The full output is in ${red.map((m) => `tests-${round}-${m.name}.txt`).join(", ")} in the run folder.`;
    check = red.map((m) => `${m.name}: ${m.command}`).join("\n");
  } else {
    problem = `\`${command}\` ${outcome(tests)}.${lastLines(tests.outputTail)}`;
    fix = `Make \`${command}\` pass. The full output is in tests-${round}.txt in the run folder.`;
    check = command!;
  }
  const finding: Finding = {
    id: `R${round}.tests`,
    severity: "must_fix",
    title: "Tests fail",
    // no path: the fix may touch whatever the plan allows, and a repeat is caught by the title
    where: "",
    problem,
    why: "The run can't be accepted while the tests fail.",
    fix,
    check,
  };
  const out: Review = { ...review, verdict: "fix", findings: [finding, ...review.findings] };
  await writeFile(join(ctx.runDir, `findings-${round}.json`), JSON.stringify(out, null, 2) + "\n");
  await writeFile(join(ctx.runDir, `round-${round}.md`), renderRound(out, round));
  return out;
}

/** Findings whose check couldn't settle them, for the summary and status.json. */
export function unverifiedOf(review: Review): Array<{ id: string; title: string }> {
  return review.findings.filter((f) => f.unverified).map((f) => ({ id: f.id, title: f.title }));
}

// headState lives with the other git reads; re-exported for the callers that import it from here
export { headState };

/**
 * Stops the run when an agent committed or switched branches. Nothing is undone; the human decides. In a run
 * worktree (`tree.worktree`) the message names it and the undo command runs there with `git -C`.
 */
export async function assertNoCommit(root: string, expected: Status["head"], role: RoleName, tree: TreeOpts = {}): Promise<void> {
  if (!expected) return;
  const now = await headState(root);
  const where = tree.member !== undefined ? ` in ${tree.member}'s worktree ${root}` : tree.worktree ? ` in the run's worktree ${root}` : "";
  const gitCmd = tree.worktree || tree.member !== undefined ? `git -C ${JSON.stringify(root)}` : "git";
  if (now.commit !== expected.commit) {
    const what = now.commit ? await describeCommit(root, now.commit) : "HEAD is gone";
    const how = expected.commit
      ? `undo it with ${gitCmd} reset --soft ${expected.commit} if that wasn't intended`
      : `git reset --soft is not possible because the repository had no commits when the run started; undo it with ${gitCmd} update-ref -d HEAD if that wasn't intended`;
    throw new Stop(`${role} made a commit (${what})${where}; ${NAME} never commits — ${how}`);
  }
  if (now.branch !== expected.branch) {
    const name = (b: string | null) => (b ? b.replace(/^refs\/heads\//, "") : "a detached HEAD");
    if (tree.worktree || tree.member !== undefined) {
      const whose = tree.member !== undefined ? `${tree.member}'s worktree` : "the run's worktree";
      throw new Stop(
        `${role} switched ${whose} ${root} to ${now.branch ? `branch ${name(now.branch)}` : name(now.branch)}; ${NAME} never changes branches — go back with ${gitCmd} checkout --detach ${expected.commit} if that wasn't intended`,
      );
    }
    throw new Stop(`${role} switched from ${name(expected.branch)} to ${name(now.branch)}; ${NAME} never changes branches — switch back if that wasn't intended`);
  }
}
