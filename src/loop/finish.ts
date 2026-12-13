import { rm } from "node:fs/promises";
import { join } from "node:path";
import { costLine, readRunLog, summarizeCost } from "../cost/summary.js";
import { DEFAULTS } from "../config/schema.js";
import { NAME } from "../constants.js";
import { diffStatSince, hasRef } from "../git/git.js";
import { labelRefs, patchMembers, type RunMember } from "../run/members.js";
import type { LogEntry, RoundRecord, Status } from "../run/store.js";
import { writeAtomic } from "../util/fs.js";
import { workspaceArg } from "../util/shell.js";
import { took } from "../util/time.js";
import { baselineTimedOut, timeoutLine } from "../steps/baseline.js";
import type { Review } from "../steps/review.js";
import { runTreeAlive } from "../worktree/tree.js";

/**
 * What the run changed since its start snapshot, as the CLI and the MCP result show it; null without a start
 * snapshot. pairloop's own files are left out of the diff. A worktree run is measured in its worktree.
 */
export async function filesChangedText(root: string, status: Status): Promise<string | null> {
  if (status.members) return membersChangedText(status);
  const ref = status.snapshots.start;
  if (!ref || !(await hasRef(root, ref))) return null;
  const { worktree, links } = status;
  if (worktree !== undefined && !(await runTreeAlive(worktree))) return null;
  const stat = await diffStatSince(worktree ?? root, ref, links);
  return stat ? `Files changed:\n${stat}` : "Files changed: none";
}

/** filesChangedText for a workspace run: each member's changes under its name; null when no member tree is left. */
async function membersChangedText(status: Status): Promise<string | null> {
  const parts: string[] = [];
  let seen = false;
  for (const m of status.members ?? []) {
    const ref = m.snapshots.start;
    if (!ref || !(await runTreeAlive(m.worktree)) || !(await hasRef(m.worktree, ref))) continue;
    seen = true;
    const stat = await diffStatSince(m.worktree, ref, m.links);
    if (stat) parts.push(`${m.name}:\n${stat}`);
  }
  if (!seen) return null;
  return parts.length ? `Files changed:\n${parts.join("\n")}` : "Files changed: none";
}

/** Names the earlier round with the most passing tests when it beats the final round. */
export function bestRoundMessage(s: Status): string | null {
  const rounds = s.rounds ?? [];
  const final = rounds.at(-1)?.tests?.passed;
  if (final === null || final === undefined) return null;
  let best: { r: RoundRecord; passed: number } | null = null;
  for (const r of rounds.slice(0, -1)) {
    const passed = r.tests?.passed;
    if (passed !== null && passed !== undefined && passed > final && (!best || passed > best.passed)) best = { r, passed };
  }
  if (!best) return null;
  return `Round ${best.r.label} passed more tests; ${NAME} restore ${s.id} ${best.r.label}${workspaceArg(s.workspace)} brings it back.`;
}

/** End-of-run lines: outcome, verdicts, open findings, time per step and the cost line. */
export async function summaryLines(runDir: string, s: Status, last: Review | null): Promise<string[]> {
  const lines = [`Run ${s.id} ${s.state}${s.reason ? `: ${s.reason}` : ""}`];
  if (s.verdicts.length) lines.push(`Verdicts: ${s.verdicts.join(", ")}`);
  const open = (last?.findings ?? []).filter((f) => f.severity !== "optional");
  if (open.length) lines.push(`Open findings: ${open.map((f) => `${f.id} ${f.title}`).join("; ")}`);
  // after more than one escalation entry: what each one left, so the person can bring back the one they like best
  const ladder = (s.rounds ?? []).filter((r) => r.agent && /^escalate(-\d+)?$/.test(r.label));
  if (ladder.length > 1) {
    lines.push(`Escalations: ${ladder.map((r) => `${r.label} by ${r.agent}`).join(", ")}; ${NAME} restore ${s.id} <round>${workspaceArg(s.workspace)} brings one back.`);
  }
  const unverified = s.unverified ?? [];
  if (unverified.length) {
    const n = unverified.length;
    lines.push(`${n} finding${n === 1 ? "" : "s"} could not be verified: ${unverified.map((f) => `${f.id} ${f.title}`).join("; ")}`);
  }

  const entries = await readRunLog(runDir);
  const ms = new Map<string, number>();
  // helper calls run inside an agent's own entry, so counting them per step would double the wall time
  for (const e of entries.filter((x) => x.role !== "helper")) ms.set(e.step, (ms.get(e.step) ?? 0) + (Date.parse(e.ended) - Date.parse(e.started)));
  if (ms.size) lines.push(`Time: ${[...ms].map(([step, t]) => `${step} ${took(t)}`).join(", ")}`);

  const helper = entries.filter((e) => e.role === "helper");
  if (helper.length) {
    const t = helper.reduce((sum, e) => sum + (Date.parse(e.ended) - Date.parse(e.started)), 0);
    lines.push(`Helper calls: ${helper.length}, ${took(t)}`);
  }

  lines.push(costLine(summarizeCost(entries)));
  return lines;
}

/**
 * After a worktree run: where the work is, where its patch is and how to take it or drop it. `patch` is null
 * when result.patch couldn't be written. Nothing for a run in the project's own tree.
 */
export function worktreeLines(s: Status, patch: string | null): string[] {
  if (s.worktree === undefined) return [];
  const lines = [`Worktree: ${s.worktree}`, patch ? `Patch: ${patch}` : "Patch: not written (see above)"];
  if (!nextLines(s).length) lines.push(`${NAME} apply ${s.id} puts it in your working tree; ${NAME} discard ${s.id} drops it.`);
  return lines;
}

/** The run stopped at its check before any change: its tests couldn't run there, or didn't finish. */
export const stoppedAtBaseline = (s: Status): boolean => s.state === "stopped" && s.baseline_due === true;

/** An ISO time as the person reads it: their own locale and timezone, e.g. "Dec 13, 2026, 3:00 PM". */
export function localTime(iso: string): string {
  return new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}

/**
 * The run's last line: what to do next. An accepted run says how to look at the changes and keep them; a run that
 * stopped for you says what needs deciding and the commands that act on it; an error or an interrupt says how to
 * resume, and a paused run says when to. A run stopped by its tests before any change says how to start again (`timeoutS`: tests.timeout_s). A worktree run prints it after the lines that say where its work is, so it is always the last line.
 */
export function nextLines(s: Status, timeoutS?: number): string[] {
  const ws = workspaceArg(s.workspace);
  const inTree = s.worktree !== undefined;
  // stopped by the tests before any change: nothing was changed, so there is nothing to resume or restore
  if (stoppedAtBaseline(s)) {
    if (s.baseline && baselineTimedOut(s.baseline)) return [timeoutLine(s.baseline, timeoutS ?? DEFAULTS.tests.timeout_s)];
    return ["Fix that, then run the same prompt again (or add --allow-failing-tests to go ahead anyway)."];
  }
  if (s.state === "accepted") {
    return [inTree ? `Take the changes: ${NAME} apply ${s.id}${ws} · drop them: ${NAME} discard ${s.id}${ws}` : "Review the changes with git status and git diff, then commit when you're happy."];
  }
  if (s.state === "interrupted") return [`Interrupted during ${s.step}; ${NAME} resume ${s.id}${ws} continues from there.`];
  if (s.state === "error") return [`Fix the cause, then ${NAME} resume ${s.id}${ws} runs ${s.step} again.`];
  if (s.state === "paused") {
    const when = s.paused?.resetsAt ? `after ${localTime(s.paused.resetsAt)}` : "later";
    return [`Paused: ${s.reason ?? "a tool says its usage limit was reached"}. Run ${NAME} resume ${s.id}${ws} ${when}`];
  }
  if (s.state !== "stopped") return [];
  const reason = (s.reason ?? "the run stopped").trim();
  const said = /[.?!]$/.test(reason) ? reason : `${reason}.`;
  const resume = `${NAME} resume ${s.id}${ws} carries on`;
  const then = inTree
    ? `${resume}, ${NAME} restore ${s.id} <round>${ws} goes back to a round, or ${NAME} discard ${s.id}${ws} drops it.`
    : `${resume}, or ${NAME} restore ${s.id} start undoes the run's changes.`;
  return [`Needs your decision: ${said} Then ${then}`];
}

/**
 * After a workspace run: where its member worktrees are, each changed member's patch (null: it couldn't be
 * written), and how to take them or drop them.
 */
export function workspaceLines(s: Status, patches: Array<{ name: string; file: string | null }>): string[] {
  if (s.workspace === undefined || s.worktree === undefined) return [];
  const lines = [`Worktrees: ${s.worktree}`];
  for (const p of patches) lines.push(`Patch for ${p.name}: ${p.file ?? "not written (see above)"}`);
  const changed = new Set(patches.map((p) => p.name));
  const same = (s.members ?? []).filter((m) => !changed.has(m.name)).map((m) => m.name);
  if (same.length) lines.push(`No changes in ${same.join(", ")}`);
  const ws = workspaceArg(s.workspace);
  if (!nextLines(s).length) lines.push(`${NAME} apply ${s.id}${ws} puts them in your working trees; ${NAME} discard ${s.id}${ws} drops them.`);
  return lines;
}

/** The patch files a worktree run's end writes, in member order: result.patch, or result-<name>.patch per member. */
export function patchFiles(status: Status): string[] {
  return status.members ? status.members.map((m) => `result-${m.name}.patch`) : ["result.patch"];
}

/**
 * Writes each member's patch from the start snapshot to its tree as it is now, in the run folder: result.patch for
 * a single-repo run (empty when nothing changed), result-<name>.patch for each workspace member that changed (an
 * unchanged member's file is removed). A patch that can't be written is removed rather than left stale, and said
 * through `say`; its entry's file is null. Never throws.
 */
export async function writeResultPatches(
  dir: string,
  status: Status,
  members: readonly RunMember[],
  say: (line: string) => void,
): Promise<Array<{ name: string; file: string | null }>> {
  let starts: Record<string, string> | undefined;
  let failure: unknown;
  try {
    starts = labelRefs(status, "start");
  } catch (e) {
    failure = e;
  }
  const names = patchFiles(status);
  const written: Array<{ name: string; file: string | null }> = [];
  for (const [i, m] of members.entries()) {
    const file = join(dir, names[i]!);
    try {
      if (!starts) throw failure;
      // one member at a time, so a member whose patch can't be built doesn't cost the others theirs
      const bytes = (await patchMembers([m], starts))[m.name]!;
      if (status.members && bytes.length === 0) {
        await rm(file, { force: true });
        continue;
      }
      await writeAtomic(file, bytes);
      written.push({ name: m.name, file });
    } catch (e) {
      await rm(file, { force: true }).catch(() => {});
      say(`could not write ${file}: ${e instanceof Error ? e.message : String(e)}`);
      written.push({ name: m.name, file: null });
    }
  }
  return written;
}
