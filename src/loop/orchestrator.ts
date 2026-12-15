import { createHash } from "node:crypto";
import { copyFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { helperIgnoredNote } from "../helper/wire.js";
import { resolveAgent } from "../agents/registry.js";
import type { Agent, AgentResult } from "../agents/types.js";
import { loadConfigWithWarnings, loadWorkspaceConfigWithWarnings, memberTests } from "../config/load.js";
import { ROLES, roleChecks, type Config, type RoleName } from "../config/schema.js";
import { DIR, NAME } from "../constants.js";
import { assertTopLevel, deleteRunRefs, headCommit, isRepo, listChanges, snapshot, snapshotRef, sweepTempIndexes, uncommittedChanges } from "../git/git.js";
import { inspectLevel } from "../rules/load.js";
import { personalRulesDir } from "../rules/personal.js";
import { clearActiveRun, setActiveRun, updateActiveStatus } from "../run/active.js";
import { missingKeys } from "../config/auth.js";
import { RunRefused } from "../run/refused.js";
import { diffMembers, labelRefs, restoreMembers, runMembers, snapshotMembers, strayEntries, type RunMember } from "../run/members.js";
import { RUN_ID, acquireLock, acquireLockIn, createRun, lockFile, lockFileIn, newRunId, newRunMarks, readStatus, runDirIn, writeStatus, type RoundRecord, type Status, type Step } from "../run/store.js";
import { chains, dropSessions } from "../run/sessions.js";
import { removeMemberTrees, startWorkspaceRun, treeGoneMessage, unusedRunId } from "../run/workspace-run.js";
import { runBuild, runEscalation, runFix } from "../steps/build.js";
import { PlanError, runPlanner, type Plan, type StepContext } from "../steps/plan.js";
import { noteText, ReviewError, reviewRound, type Review } from "../steps/review.js";
import { AgentFailure, agentFailure, failureCause } from "../steps/output.js";
import { SAME_TESTS_FAILING, stuckSignals } from "../steps/stuck.js";
import { combineTests, failingNames, runTests, type TestResult } from "../steps/tests.js";
import { baselineFailure, baselineTimedOut, environmentFailure, runBaseline, stillUntestable, testCounts, testOutcome, testsFailedBeforeNotes } from "../steps/baseline.js";
import { loadPlan, readReview, readReviewIfAny, testResult } from "./files.js";
import { assertWithinCaps, dayCapReached, SpendCapReached } from "../cost/limits.js";
import { readRunLog, summarizeCost } from "../cost/summary.js";
import { bestRoundMessage, filesChangedText, localTime, nextLines, patchFiles, stoppedAtBaseline, summaryLines, workspaceLines, worktreeLines, writeResultPatches } from "./finish.js";
import { Aborted, assertMembersUnmoved, headState, readOnly, requireGreenTests, Stop, unverifiedOf, verifyOrRestore, type TreeOpts } from "./guard.js";
import { createRunTree, keepRunTree, keptTreesWarning, removeRunTree } from "../worktree/tree.js";
import type { Workspace } from "../workspace/file.js";
import { shownPath, workspaceArg } from "../util/shell.js";
import { Progress, type ProgressSink } from "./progress.js";

export { RunRefused };

export type LoopOptions = {
  signal?: AbortSignal;
  /** Replaces registry resolution per role; tests pass FakeAgents here. */
  agents?: Partial<Record<RoleName, Agent | null>>;
  /**
   * Replaces registry resolution for each escalation entry, in list order; tests pass FakeAgents here. When given, its
   * first agent is the escalation agent, whatever `agents.escalation` says.
   */
  escalations?: Array<Agent | null>;
  log?: (m: string) => void;
  /**
   * Work in a worktree of HEAD plus the user's current changes (`.pairloop/worktrees/<id>`) and hand back
   * result.patch, leaving the project's tree alone. Left out: the config's worktree.default.
   */
  worktree?: boolean;
  /** The new run's id, when the caller needs it before the run starts (the queue worker); a fresh one otherwise. */
  runId?: string;
  /**
   * Called once the new run holds its lock, before its worktree or run folder exists; a throw ends the run
   * there. The queue worker records the run id on its item here.
   */
  onStart?: () => Promise<void>;
  /**
   * Work across this workspace's member repos: one worktree each, in `<stateDir>/worktrees/<id>/`, with the run
   * folder and locks in the state folder. The workspace's config applies; `root` is not used.
   */
  workspace?: Workspace;
  /**
   * Where a running agent step's live progress goes: redrawn in place on a terminal, or a plain line every
   * minute. Left out: a plain line through `log`.
   */
  progress?: ProgressSink;
  /**
   * Say what the run changed (`Files changed:`) at its end, just before the line that says what to do next, so
   * that line is the last one. The command line and the MCP server ask for it.
   */
  filesChanged?: boolean;
  /**
   * Carry on when the tests fail before any change (`--allow-failing-tests`): the failure is recorded, the reviewer
   * is told what failed, and the tests don't gate the run. Left out: such a run stops before any agent works.
   */
  allowFailingTests?: boolean;
  /**
   * The folder whose `spend/` day ledger limits.day_usd counts against. Left out: the run's own state folder. Bench
   * passes its project's `.pairloop`, since its runs work in throwaway trees whose state goes with them.
   */
  spendDir?: string;
};
export type LoopResult = { runId: string; exitCode: 0 | 1 | 3; status: Status };

type Run = {
  /** Where the agents work: the project, the run's worktree, or the folder holding a workspace run's member worktrees. */
  root: string;
  /** The project: config, rules, the run folder and the locks live here. The workspace folder for a workspace run. */
  project: string;
  /** The repos the run works in; every snapshot, diff, restore and patch goes through them. */
  members: RunMember[];
  worktree: boolean;
  dir: string;
  config: Config;
  /** `agents.escalation` is the escalation entry the run is on; escalationAgent(i) resolves entry i. */
  agents: Record<RoleName, Agent | null>;
  escalationAgent(index: number): Agent | null;
  status: Status;
  signal?: AbortSignal;
  log(m: string): void;
  ctx: StepContext;
  /** LoopOptions.filesChanged */
  filesChanged: boolean;
};

const EDIT_STEPS: Step[] = ["build", "fix", "escalate"];

function resolveAgents(config: Config, override: LoopOptions["agents"] = {}, escalations?: LoopOptions["escalations"]): Record<RoleName, Agent | null> {
  const out = {} as Record<RoleName, Agent | null>;
  for (const r of ROLES) out[r] = r in override ? (override[r] ?? null) : resolveAgent(config, r);
  if (escalations) out.escalation = escalations[0] ?? null;
  return out;
}

/** Each member's test command by name, for a workspace run; empty for a single-repo run. */
type MemberCommands = Record<string, string | null>;

/** A run works in `status.worktree` when it has one, otherwise in the project itself. */
function makeRun(project: string, dir: string, config: Config, bare: Run["agents"], status: Status, opts: LoopOptions, tests: MemberCommands = {}): Run {
  const plainLog = opts.log ?? (() => {});
  const progress = new Progress(opts.progress ?? { line: plainLog }, plainLog);
  // every line goes through the reporter, so a live progress line is never torn by one
  const log = (m: string) => progress.say(m);
  const stepName = () => (status.step === "final_review" ? "final review" : status.step);
  const agents = Object.fromEntries(ROLES.map((r) => [r, bare[r] ? progress.wrap(bare[r], stepName) : null])) as Run["agents"];
  // each escalation entry's agent, resolved once, when the run first needs it; entry 0 is the one resolved with the rest
  const ladder = new Map<number, Agent | null>([[0, agents.escalation]]);
  const escalationAgent = (i: number): Agent | null => {
    if (!ladder.has(i)) {
      const a = opts.escalations ? (opts.escalations[i] ?? null) : resolveAgent(config, "escalation", i);
      ladder.set(i, a ? progress.wrap(a, stepName) : null);
    }
    return ladder.get(i)!;
  };
  // a run resumed part way up the ladder is on its entry from the start
  agents.escalation = escalationAgent(status.escalation_index ?? 0);
  const root = status.worktree ?? project;
  const links = status.links ?? [];
  const worktree = status.worktree !== undefined;
  const members = runMembers(status, project, root);
  const ws = opts.workspace;
  const ctx: StepContext = {
    root, members, runDir: dir, config, status, agents, log,
    ...(ws ? { workspace: { file: ws.file, stateDir: ws.stateDir, tests } } : worktree ? { project, links } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.spendDir ? { spendDir: opts.spendDir } : {}),
  };
  return { root, project, members, worktree, dir, config, agents, escalationAgent, status, log, ctx, filesChanged: opts.filesChanged === true, ...(opts.signal ? { signal: opts.signal } : {}) };
}

const treeOpts = (run: Run): TreeOpts => ({ worktree: run.worktree });

async function prepare(root: string, opts: LoopOptions): Promise<{ config: Config; agents: Run["agents"]; tests: MemberCommands }> {
  const ws = opts.workspace;
  if (!ws) {
    if (!(await isRepo(root))) throw new RunRefused(`${root} is not inside a git repository`);
    await assertTopLevel(root);
  }
  for (const n of ws?.notes ?? []) opts.log?.(`warning: ${n}`);
  const { config, warnings } = ws ? await loadWorkspaceConfigWithWarnings(ws) : await loadConfigWithWarnings(root);
  for (const w of warnings) opts.log?.(`warning: ${w}`);
  // before any agent runs: a key variable that isn't set would fail every call of the role, and may cost a try each
  const unset = missingKeys(config);
  if (unset.length) throw new RunRefused(unset.join("\n"));
  for (const { role, label, config: c } of roleChecks(config)) {
    const note = helperIgnoredNote(c, role);
    if (note) opts.log?.(`warning: ${label}${note.slice(role.length)}`);
  }
  const personal = personalRulesDir();
  const mine = await inspectLevel(personal);
  for (const n of mine.notes) opts.log?.(`warning: ${n}`);
  if (mine.hasText) opts.log?.(`using your rules from ${personal}`);
  const tests: MemberCommands = {};
  if (ws) {
    // a workspace's own rule files are read like personal ones: a bad one is skipped, said once here
    const shared = await inspectLevel(join(ws.stateDir, "rules"), ws.stateDir);
    for (const n of shared.notes) opts.log?.(`warning: ${n}`);
    for (const m of ws.members) {
      // a member's rules too, and only from files inside the member repo
      const own = await inspectLevel(join(m.repo, DIR, "rules"), m.repo);
      for (const n of own.notes) opts.log?.(`warning: ${n}`);
      const t = await memberTests(ws, config, m.name);
      tests[m.name] = t.command;
      if (t.note) opts.log?.(`[test] ${t.note}`);
    }
  }
  // a later escalation entry is resolved when the run climbs to it, but a config mistake in it is said now, before any call
  if (!opts.escalations) for (let i = 1; i < config.escalations.length; i++) resolveAgent(config, "escalation", i);
  return { config, agents: resolveAgents(config, opts.agents, opts.escalations), tests };
}

export async function runLoop(root: string, prompt: string, opts: LoopOptions = {}): Promise<LoopResult> {
  if (opts.runId !== undefined && !RUN_ID.test(opts.runId)) throw new RunRefused(`not a run id: ${opts.runId}`);
  const { config, agents, tests } = await prepare(root, opts);
  // at the day cap no call could be made: refused before the lock, the worktree, its setup and the baseline tests cost anything
  const day = await dayCapReached(config, opts.spendDir ?? (opts.workspace ? opts.workspace.stateDir : join(root, DIR)));
  if (day) throw new RunRefused(new SpendCapReached("day", day.spent, day.limit).message, "cap");
  const id = opts.runId ?? newRunId();
  if (opts.workspace) return runInWorkspace(opts.workspace, prompt, id, config, agents, opts, tests);
  if (opts.worktree ?? config.worktree.default) return runInWorktree(root, prompt, id, config, agents, opts);
  const release = await acquireLock(root, id);
  try {
    await opts.onStart?.();
    await warnKeptTrees(root, config, opts.log);
    await sweepTempIndexes(root);
    const changed = config.git.require_clean ? await uncommittedChanges(root) : [];
    if (changed.length) {
      throw new RunRefused(
        `the working tree has uncommitted changes (${listChanges(changed)}); commit or stash them, or set git.require_clean to false; or run it in a worktree, which leaves your files alone: ${NAME} run --worktree ${promptArg(prompt)}`,
      );
    }
    // snapshot first: if it fails there is no run folder without a status.json to explain it
    const start = await snapshot(root, id, "start");
    const { dir } = await createRun(root, prompt, id);
    const now = new Date().toISOString();
    const status: Status = {
      id, prompt, state: "running", step: "plan", round: 0, replans: 0, verdicts: [],
      snapshots: { start }, started_at: now, updated_at: now, base_ref: (await headCommit(root)) ?? "",
      head: await headState(root), label: "start", rounds: [], ...newRunMarks(opts.allowFailingTests),
    };
    await writeStatus(dir, status);
    setActiveRun({ root, dir, status });
    return await drive(makeRun(root, dir, config, agents, status, opts));
  } finally {
    clearActiveRun(id);
    await release();
  }
}

/**
 * A run in its own worktree. The lock comes first, so a refusal (parallel.max reached) costs nothing; then the
 * worktree, its start snapshot and the run folder in the project. The project's tree, index and HEAD are only
 * read, so require_clean doesn't apply. Whatever the outcome once the run exists, result.patch is written.
 */
async function runInWorktree(project: string, prompt: string, id: string, config: Config, agents: Run["agents"], opts: LoopOptions): Promise<LoopResult> {
  const release = await acquireLock(project, id, { worktree: true, max: config.parallel.max });
  let run: Run | undefined;
  try {
    await opts.onStart?.();
    const tree = await createRunTree(project, id, config.worktree, { setupTimeoutS: config.tests.timeout_s, ...(opts.signal ? { signal: opts.signal } : {}) });
    opts.log?.(`[worktree] ${tree.path}: the run starts from HEAD plus your current changes; your own tree is left alone`);
    for (const note of tree.notes) opts.log?.(`[worktree] ${note}`);
    let status: Status;
    let dir: string;
    try {
      await sweepTempIndexes(tree.path);
      const start = await snapshot(tree.path, id, "start", tree.links);
      ({ dir } = await createRun(project, prompt, id));
      const now = new Date().toISOString();
      status = {
        id, prompt, state: "running", step: "plan", round: 0, replans: 0, verdicts: [],
        snapshots: { start }, started_at: now, updated_at: now, base_ref: (await headCommit(tree.path)) ?? "",
        head: await headState(tree.path), label: "start", rounds: [], worktree: tree.path, links: tree.links, ...newRunMarks(opts.allowFailingTests),
      };
      await writeStatus(dir, status);
    } catch (e) {
      // no run to discard it through: the worktree goes too
      await removeRunTree(project, id).catch(() => {});
      throw e;
    }
    keepRunTree(project, id);
    setActiveRun({ root: project, dir, status, lock: lockFile(project, id, true) });
    run = makeRun(project, dir, config, agents, status, opts);
    return await drive(run);
  } finally {
    // the run's final status is saved; a hard exit while the patch is written must not turn it into interrupted
    clearActiveRun(id);
    if (run) await handBack(run);
    await release();
  }
}

/**
 * A workspace run: like a worktree run, with one worktree per member in `<stateDir>/worktrees/<id>/` (the agents'
 * working folder, holding nothing else), the lock in `<stateDir>/locks/` counted against the workspace's
 * parallel.max, and the run folder in `<stateDir>/runs/`. A member's own lock and tree are never touched.
 */
async function runInWorkspace(
  ws: Workspace,
  prompt: string,
  drawn: string,
  config: Config,
  agents: Run["agents"],
  opts: LoopOptions,
  tests: MemberCommands,
): Promise<LoopResult> {
  if (opts.worktree === false) throw new RunRefused("a workspace run always works in worktrees of its members; leave out --here");
  const id = await unusedRunId(ws, drawn, opts.runId !== undefined);
  const release = await acquireLockIn(ws.stateDir, id, { worktree: true, max: config.parallel.max });
  let run: Run | undefined;
  try {
    await opts.onStart?.();
    const { dir, status } = await startWorkspaceRun(ws, prompt, id, config, opts);
    setActiveRun({ root: ws.folder, dir, status, lock: lockFileIn(ws.stateDir, id, true) });
    run = makeRun(ws.folder, dir, config, agents, status, opts, tests);
    return await drive(run);
  } finally {
    clearActiveRun(id);
    if (run) await handBack(run, ws);
    await release();
  }
}

export async function resumeLoop(root: string, runId: string, opts: LoopOptions = {}): Promise<LoopResult> {
  if (!RUN_ID.test(runId)) throw new RunRefused(`no run named ${runId}`);
  const { config, agents, tests } = await prepare(root, opts);
  const ws = opts.workspace;
  const state = ws ? ws.stateDir : join(root, DIR);
  const project = ws ? ws.folder : root;
  const dir = runDirIn(state, runId);
  const load = () =>
    readStatus(dir).catch((e: NodeJS.ErrnoException) => {
      throw e.code === "ENOENT" ? new RunRefused(`no run named ${runId}`) : e;
    });
  // which lock the run takes depends on where it works
  const first = await load();
  if (ws && first.workspace !== ws.file) throw new RunRefused(`run ${runId} is not a run of ${ws.file}`);
  // tests and trees are found by member name; a renamed or removed member would be skipped without a word
  if (ws && first.members) {
    for (const m of first.members) {
      const now = ws.members.find((w) => w.name === m.name);
      if (!now || now.repo !== m.repo) {
        throw new RunRefused(`run ${runId} can't be resumed: ${m.name} is no longer a member of ${ws.file} (or points at another repo); put it back, or discard the run`);
      }
    }
  }
  const inWorktree = first.worktree !== undefined;
  const release = await acquireLockIn(state, runId, inWorktree ? { worktree: true, max: config.parallel.max } : undefined);
  let run: Run | undefined;
  try {
    const status = await load();
    if (status.state === "accepted" || status.state === "applied" || status.state === "discarded") {
      throw new RunRefused(`run ${runId} was ${status.state}; there is nothing to resume`);
    }
    if ((status.worktree !== undefined) !== inWorktree) throw new RunRefused(`run ${runId} changed while starting; try again`);
    const gone = await treeGoneMessage(status);
    if (gone) throw new RunRefused(gone);
    // a run stopped at a cap stays stopped until the cap is raised (or the day turns)
    await assertWithinCaps(config, dir, opts.spendDir ?? state).catch((e) => {
      throw e instanceof SpendCapReached ? new RunRefused(e.message, "cap") : e;
    });
    // a patch on disk always matches the worktree: this one goes now, and the end of the run writes it again
    if (status.worktree !== undefined) for (const f of patchFiles(status)) await rm(join(dir, f), { force: true });
    const work = status.worktree ?? root;
    if (!inWorktree) await warnKeptTrees(root, config, opts.log);
    if (status.paused?.resetsAt && Date.parse(status.paused.resetsAt) > Date.now()) {
      opts.log?.(`note: the ${status.paused.role}'s tool said its usage limit resets at ${localTime(status.paused.resetsAt)}; trying now anyway`);
    }
    status.state = "running";
    delete status.reason;
    delete status.paused;
    // the earlier stop's figure is stale once calls are made again; end() writes a new one
    delete status.cost;
    // the human may have committed while the run was stopped; only moves from here on are the agents'
    if (status.members) {
      for (const m of status.members) {
        await sweepTempIndexes(m.worktree);
        m.head = await headState(m.worktree);
      }
    } else {
      await sweepTempIndexes(work);
      status.head = await headState(work);
    }
    setActiveRun({ root: project, dir, status, lock: lockFileIn(state, runId, inWorktree) });
    run = makeRun(project, dir, config, agents, status, opts, tests);
    if (EDIT_STEPS.includes(status.step)) await restartEditStep(run);
    await save(run);
    return await drive(run);
  } finally {
    clearActiveRun(runId);
    if (run?.worktree) await handBack(run, ws);
    await release();
  }
}

/** In the project's own tree, tests.command may also collect the tests in kept worktrees; say so once. */
async function warnKeptTrees(root: string, config: Config, log: LoopOptions["log"]): Promise<void> {
  const w = await keptTreesWarning(root, config.tests.command);
  if (w) log?.(`warning: ${w}`);
}

/**
 * Ends every worktree run, whatever its outcome: result.patch in the run folder holds the binary diff from the
 * start snapshot to the worktree as it is now (empty when nothing changed), then the lines that say where the
 * work is and how to take it or drop it. A workspace run writes result-<member>.patch for each member that
 * changed instead. Never throws, so the run's own result or error is what the caller sees; a patch that couldn't
 * be written is removed rather than left stale.
 */
async function handBack(run: Run, ws?: Workspace): Promise<void> {
  const say = (line: string) => {
    try {
      run.log(line);
    } catch {
      /* nowhere to report it */
    }
  };
  if (stoppedAtBaseline(run.status)) {
    // stopped before any change: the worktrees hold nothing, so they go, with their snapshot refs
    const id = run.status.id;
    let removed = true;
    if (ws) await removeMemberTrees(ws, id, run.members, say);
    else {
      removed = await removeRunTree(run.project, id).then(
        () => true,
        (e: Error) => (say(`[worktree] could not remove ${run.root}: ${e.message}`), false),
      );
      await deleteRunRefs(run.project, id).catch(() => {});
    }
    if (removed) say(`[worktree] removed ${run.root}: the run stopped before any change`);
    for (const line of nextLines(run.status, run.config.tests.timeout_s)) say(line);
    return;
  }
  const written = await writeResultPatches(run.dir, run.status, run.members, say);
  const lines = run.status.members ? workspaceLines(run.status, written) : worktreeLines(run.status, written[0]?.file ?? null);
  for (const line of [...(await filesLines(run)), ...lines, ...nextLines(run.status, run.config.tests.timeout_s)]) say(line);
}

/** The run's `Files changed:` lines when the caller asked for them; none when they can't be worked out. */
async function filesLines(run: Run): Promise<string[]> {
  if (!run.filesChanged) return [];
  const text = await filesChangedText(run.project, run.status).catch(() => null);
  return text ? [text] : [];
}

/**
 * An edit step that was cut short starts again from the tree it began with; the half-done tree is kept. The
 * implementer's and reviewer's sessions remember files that are no longer there, so they go.
 */
async function restartEditStep(run: Run): Promise<void> {
  const { status } = run;
  const label = status.label ?? "start";
  if ((await diffAt(run, label)) === "") return;
  const kept = await keepTree(run, "before-resume");
  await restoreMembers(run.members, refs(run, label));
  dropSessions(status, ["implementer", "reviewer"]);
  run.log(`Retrying ${status.step}. Your files from the failed attempt are saved; to get them back: ${NAME} restore ${status.id} ${kept}${workspaceArg(status.workspace)}`);
}

/**
 * The label of a snapshot holding the current tree, before pairloop overwrites it. That is the current label when
 * the tree still matches it; otherwise (a human edited it, or a step was cut short) a new snapshot under an
 * unused `<base>`, `<base>-2`, … label, so an earlier one is never overwritten.
 */
async function keepTree(run: Run, base: string): Promise<string> {
  const { status } = run;
  const label = status.label ?? "start";
  if ((await diffAt(run, label)) === "") return label;
  let kept = base;
  for (let i = 2; status.snapshots[kept]; i++) kept = `${base}-${i}`;
  status.snapshots[kept] = await snap(run, kept);
  return kept;
}

// ---- driver -------------------------------------------------------------------------------------

async function drive(run: Run): Promise<LoopResult> {
  const { status } = run;
  for (;;) {
    if (run.signal?.aborted) return end(run, "interrupted", 1);
    if (status.step === "done") return end(run, "accepted", 0);
    const before = structuredClone(status);
    updateActiveStatus(before);
    try {
      const next = status.baseline_due ? await baselineStep(run) : await runStep(run);
      if (run.signal?.aborted) throw new Aborted();
      status.step = next;
      await save(run);
    } catch (e) {
      if (run.signal?.aborted || e instanceof Aborted) {
        reset(status, before);
        return end(run, "interrupted", 1);
      }
      if (e instanceof Stop) {
        if (e.resumeAt) status.step = e.resumeAt;
        return end(run, "stopped", 3, e.message);
      }
      if (e instanceof SpendCapReached) {
        // the call never started; the step runs again on resume, once the cap is raised
        reset(status, before);
        return end(run, "stopped", 3, e.message);
      }
      if (e instanceof AgentFailure && e.limit) {
        // nothing is restored, so the sessions stay; resume runs the step again once the limit resets
        reset(status, before);
        const { role, message, resetsAt } = e.limit;
        status.paused = { role, message, ...(resetsAt ? { resetsAt } : {}) };
        run.log(`[${status.step}] ${agentName(run, role as RoleName)}: ${message}`);
        return end(run, "paused", 3, `${agentName(run, role as RoleName)} says its usage limit was reached`);
      }
      reset(status, before);
      return end(run, "error", 1, e instanceof Error ? e.message : String(e), e instanceof AgentFailure ? e.outFile : undefined);
    }
  }
}

async function runStep(run: Run): Promise<Step> {
  switch (run.status.step) {
    case "plan":
      return planStep(run);
    case "gate":
      return gateStep(run);
    case "build":
      return buildStep(run);
    case "test":
      return testStep(run);
    case "review":
      return reviewStep(run, false);
    case "fix":
      return fixStep(run);
    case "escalate":
      return escalateStep(run);
    case "final_review":
      return reviewStep(run, true);
    case "done":
      return "done";
  }
}

/** The prompt as it can be pasted after `run`: itself, quoted, when it is one short line; else a placeholder to fill in. */
function promptArg(prompt: string): string {
  const p = prompt.trim();
  if (p.length > 80 || /[\r\n"$`\\!]/.test(p)) return '"…"';
  return `"${p}"`;
}

async function end(run: Run, state: Status["state"], exitCode: LoopResult["exitCode"], reason?: string, outFile?: string): Promise<LoopResult> {
  const { status } = run;
  status.state = state;
  if (reason) status.reason = reason;
  else delete status.reason;
  // a log that can't be read must not cost the run its final status
  try {
    status.cost = summarizeCost(await readRunLog(run.dir));
  } catch (e) {
    delete status.cost;
    run.log(`could not add up the run's cost: ${e instanceof Error ? e.message : String(e)}`);
  }
  await save(run);
  // a worktree run lists its files, then says what to do next, after where its work is, when it hands the work back
  const files = run.worktree ? [] : await filesLines(run);
  if (state === "error") {
    run.log(`Error during ${status.step}: ${reason}`);
    if (outFile) run.log(`see ${shownPath(outFile)}`);
  } else if (state !== "interrupted" && state !== "paused") {
    const best = bestRoundMessage(status);
    if (best) run.log(best);
    const last = status.last_review_round ? await readReview(run.dir, status.last_review_round) : null;
    for (const line of await summaryLines(run.dir, status, last)) run.log(line);
  }
  if (status.notes?.length) for (const line of ["Notes for you:", ...status.notes.map((n) => `- ${noteText(n)}`)]) run.log(line);
  for (const line of files) run.log(line);
  // a worktree run's next step comes last, after handBack says where its work is
  if (!run.worktree) for (const line of nextLines(status, run.config.tests.timeout_s)) run.log(line);
  return { runId: status.id, exitCode, status };
}

// ---- steps --------------------------------------------------------------------------------------

/**
 * A new run's first step: the tests on the unchanged tree (tests-0.txt), so a suite that already fails can't pass
 * for something the change broke. When they couldn't run (a missing program, package or test script) the run stops
 * before any agent works, unless it was started with --allow-failing-tests. Tests that didn't finish always stop it:
 * a watch mode or a hang would time out every round. Tests that ran and failed carry on: the prompt may be about
 * them, and they still gate the run at the end. A run resumed after that stop checks again; one from before 0.1.2
 * never does.
 */
async function baselineStep(run: Run): Promise<Step> {
  const { status } = run;
  if (run.config.tests.baseline) {
    const t = await runBaseline(run.ctx);
    if (run.signal?.aborted) throw new Aborted();
    delete status.baseline_environment;
    if (t) {
      status.baseline = testCounts(t);
      if (baselineTimedOut(t)) throw new Stop("the tests didn't finish before any change");
      if (environmentFailure(t)) {
        status.baseline_environment = true;
        if (!status.allow_failing_tests) {
          for (const line of baselineFailure(run.ctx, t)) run.log(line);
          throw new Stop("the tests can't run before any change");
        }
        run.log("[test] carrying on (--allow-failing-tests): while these tests still can't run they won't hold this run back; once they run, they gate it as usual");
      }
    }
  }
  delete status.baseline_due;
  return status.step;
}

/** How a thing the plan leaves out or does otherwise than the prompt asks starts, in the log and in the notes for the person. */
const DIFFERS = "the plan differs from your prompt";

async function planStep(run: Run): Promise<Step> {
  const { status } = run;
  let feedback: string | undefined;
  if (status.replans > 0) {
    // a replan starts from the starting tree; the tree it replaces stays in a snapshot
    if (status.label !== "start" && (await diffAt(run, "start")) !== "") {
      const kept = await keepTree(run, "before-replan");
      await restoreMembers(run.members, refs(run, "start"));
      run.log(`[replan] back to the starting tree; the earlier attempt is kept: ${NAME} restore ${status.id} ${kept}${workspaceArg(status.workspace)}`);
    }
    status.label = "start";
    // the new plan starts over from the starting tree; only the planner keeps its session
    dropSessions(status, ["implementer", "reviewer"]);
    if (status.last_review_round) feedback = issues(await readReview(run.dir, status.last_review_round));
  }
  run.log(`[plan] ${agentName(run, "planner")}`);
  let plan: Plan;
  try {
    plan = await readOnly(run.members, run.status.id, "planner", () => runPlanner(run.ctx, feedback ? { feedback } : {}), heads(run), treeOpts(run), dropOwnSession(run, "planner"));
  } catch (e) {
    if (e instanceof PlanError && !run.signal?.aborted) throw new Stop(e.message);
    throw e;
  }
  // the planner may have answered on stdout only; later steps read the plan from this file
  await writeFile(join(run.dir, "plan.md"), plan.raw);
  // said now, while stopping the run still saves the build, and again with the result; a replan replaces the last plan's
  for (const d of plan.differs ?? []) run.log(`[plan] ${DIFFERS}: ${d}`);
  const notes = [...(status.notes ?? []).filter((n) => !n.title.startsWith(`${DIFFERS}: `)), ...(plan.differs ?? []).map((d) => ({ title: `${DIFFERS}: ${d}`, detail: "" }))];
  if (notes.length) status.notes = notes;
  else delete status.notes;
  return "gate";
}

async function gateStep(run: Run): Promise<Step> {
  const plan = await loadPlan(run.dir);
  if (!run.config.loop.difficulty_gate || plan.difficulty !== "hard") return "build";
  if (!run.agents.escalation) throw new Stop("the plan rates this task hard and no escalation agent is configured (loop.difficulty_gate)");
  run.log("[gate] the plan rates this task hard; it goes straight to escalation");
  return "escalate";
}

async function buildStep(run: Run): Promise<Step> {
  const { status } = run;
  run.log(`[build] ${agentName(run, "implementer")}`);
  const res = await runBuild(run.ctx, await loadPlan(run.dir));
  await warnStrays(run);
  if (await handOver(run, res)) return "escalate";
  await checkAgent(run, "implementer", res);
  if (await unchanged(run)) return escalate(run, "stuck: no change", "build");
  await newRound(run, status.round === 0 ? "build" : `build-${status.round + 1}`);
  return "test";
}

async function fixStep(run: Run): Promise<Step> {
  const n = lastReviewRound(run);
  run.log(`[fix] ${agentName(run, "implementer")}`);
  const res = await runFix(run.ctx, await loadPlan(run.dir), await readReview(run.dir, n), n);
  await warnStrays(run);
  if (await handOver(run, res)) return "escalate";
  await checkAgent(run, "implementer", res);
  if (await unchanged(run)) return escalate(run, "stuck: no change", "fix");
  await newRound(run, `fix-${n}`);
  return "test";
}

async function escalateStep(run: Run): Promise<Step> {
  const { status } = run;
  // the entry the run is on: the first, until a final review or a failed entry moves the run up the list
  const index = (status.escalation_index ??= 0);
  run.agents.escalation = run.escalationAgent(index);
  const review = status.last_review_round ? await readReview(run.dir, status.last_review_round) : null;
  const diff = await diffAt(run, "start");
  run.log(`[escalate] ${agentName(run, "escalation")}`);
  // only the first entry hears about the implementer; a later one hears about the entry before it
  const earlier = index === 0 ? (status.handed_over ? { handedOver: status.handed_over } : {}) : { before: entryName(run, index - 1), ...(status.escalation_failed ? { failed: status.escalation_failed } : {}) };
  const res = await runEscalation(run.ctx, await loadPlan(run.dir), review, diff, earlier);
  await warnStrays(run);
  if (await moveOn(run, index, res)) return "escalate";
  await checkAgent(run, "escalation", res);
  delete status.handed_over;
  delete status.escalation_failed;
  await newRound(run, escalationLabel(index));
  current(run).agent = agentName(run, "escalation");
  return "test";
}

/**
 * An escalation entry whose agent failed hands the step to the next entry, when the list has one: a ladder is there to
 * try another agent. What the failed one left in the tree is kept as a snapshot and set aside, so the next entry starts
 * from the tree the failed one was given, with the same review. A usage limit (the run pauses), a spend cap (thrown
 * before this), an abort, a moved HEAD and a setup mistake (an unset key, a missing program) still end the run here.
 */
async function moveOn(run: Run, index: number, res: AgentResult): Promise<boolean> {
  if (res.ok || res.limit || res.setup || index + 1 >= run.config.escalations.length) return false;
  if (run.signal?.aborted) throw new Aborted();
  await assertMembersUnmoved(run.members, heads(run), "escalation", treeOpts(run));
  const { status } = run;
  const from = status.label ?? "start";
  const kept = await keepTree(run, `${escalationLabel(index)}-failed`);
  if (kept !== from) await restoreMembers(run.members, refs(run, from));
  const cause = failureCause(res);
  const next = run.escalationAgent(index + 1);
  run.log(`[escalate] ${agentName(run, "escalation")} failed: ${cause.split("\n")[0]}; trying the next escalation agent: ${next?.name ?? "none"}`);
  if (kept !== from) run.log(`[escalate] what it left is kept: ${NAME} restore ${status.id} ${kept}${workspaceArg(status.workspace)}`);
  delete status.handed_over;
  status.escalation_failed = cause;
  status.escalation_index = index + 1;
  run.agents.escalation = next;
  return true;
}

/** An escalation entry as the next entry's prompt names it: its model for a direct endpoint call, else its tool. */
function entryName(run: Run, index: number): string {
  const a = run.escalationAgent(index);
  return a?.label ?? a?.name ?? "none";
}

async function testStep(run: Run): Promise<Step> {
  const ws = run.ctx.workspace;
  run.log(`[test] ${ws ? run.members.map((m) => `${m.name}: ${ws.tests[m.name] ?? "no test command"}`).join("; ") : (run.config.tests.command ?? "no test command")}`);
  const started = Date.now();
  const t = await runTests(run.ctx, run.status.round);
  if (run.signal?.aborted) throw new Aborted();
  run.log(`[test] ${t.ran ? testOutcome(t, Date.now() - started, run.dir, run.status.round) : "skipped: nothing to run"}`);
  current(run).tests = testCounts(t);
  return isEscalationLabel(run.status.label) ? "final_review" : "review";
}

/** This round's tests without the parts `untestable` names: none left (or the single repo named) means nothing gates. */
function gatingTests(tests: TestResult, untestable: ReadonlySet<string>): TestResult {
  if (!untestable.size) return tests;
  if (!tests.members) return untestable.has("") ? { ...tests, ran: false } : tests;
  return combineTests(tests.members.filter((m) => !untestable.has(m.name)));
}

async function reviewStep(run: Run, final: boolean): Promise<Step> {
  const { status } = run;
  const rec = current(run);
  const plan = await loadPlan(run.dir);
  const diff = await diffAt(run, "start");
  const tests = await testResult(run.dir, rec);
  const baseline = status.baseline ? await testResult(run.dir, { round: 0, label: "baseline", tests: status.baseline }) : undefined;
  const previous = await previousReview(run);

  const since = await sinceLastReview(run);
  const input = { plan, diff, tests, ...(baseline ? { baseline } : {}), ...(previous ? { previous } : {}), ...(since !== undefined ? { since } : {}) };
  const step = final ? "final review" : "review";
  run.log(`[${step}] ${agentName(run, "reviewer")}`);
  const ask = (fresh: boolean) =>
    readOnly(run.members, run.status.id, "reviewer", () => reviewRound(run.ctx, status.round, input, fresh ? { fresh } : {}), heads(run), treeOpts(run), dropOwnSession(run, "reviewer"));
  const asked = async (fresh: boolean) => {
    try {
      return await ask(fresh);
    } catch (e) {
      if (e instanceof ReviewError && !run.signal?.aborted) throw new Stop(e.message);
      throw e;
    }
  };
  // with --allow-failing-tests: the tests (or members) that couldn't run before the change and still can't
  const untestable = stillUntestable(status, rec.tests);
  /** A review as the run acts on it: checks run, and red tests overrule an accept. Every review goes through this. */
  const settle = async (r: Review): Promise<Review> => {
    if (run.signal?.aborted) throw new Aborted();
    // before the checks run: a test-command check can't settle anything for those
    const before = await testsFailedBeforeNotes(run.ctx, r, status.round, untestable);
    for (const f of before.moved) run.log(`[${step}] ${f.id} ${f.title}: the tests already failed before the change, so it goes in the notes for you`);
    const verified = await verifyOrRestore(run.ctx, before.review, status.round);
    // they don't gate the run either; every other test does, and the reviewer saw both outputs
    return requireGreenTests(run.ctx, verified, gatingTests(tests, untestable), status.round);
  };
  const first = await asked(false);
  let review = await settle(first.review);
  // A reviewer that carried earlier history may lean on it and re-raise old findings whose checks now pass. When the
  // round would end accepted once those are settled, one in a new session judges it afresh, and its review decides.
  // A carried accept that red tests overrule is not checked again: it would be overruled whatever the fresh one said.
  if (run.config.review.fresh_final && first.carried && accepts(review)) {
    run.log(`[${step}] fresh final review`);
    const fresh = await asked(true);
    // the settled chained review is kept as findings-<n>-chained.json; the fresh one takes the round's place
    await actOnFinal(run.dir, status.round);
    review = await settle(fresh.review);
  }
  const unverified = unverifiedOf(review);
  if (unverified.length) status.unverified = unverified;
  else delete status.unverified;

  for (const n of review.notes ?? []) {
    const notes = (status.notes ??= []);
    if (!notes.some((x) => x.title === n.title)) notes.push(n);
  }
  rec.diff_sha = createHash("sha256").update(diff).digest("hex");
  status.last_review_round = status.round;
  status.verdicts.push(review.verdict);
  return final ? decideFinal(run, review) : decide(run, review);
}

// ---- decisions ----------------------------------------------------------------------------------

const hasMustFix = (r: Review) => r.findings.some((f) => f.severity === "must_fix");

/** The reviewer's answer would end the run accepted: accept, or a fix with nothing that must be fixed. */
const accepts = (r: Review) => r.verdict === "accept" || (r.verdict === "fix" && !hasMustFix(r));

async function decide(run: Run, review: Review): Promise<Step> {
  const { status } = run;
  switch (review.verdict) {
    case "accept":
      return "done";
    case "fix": {
      // verification can leave nothing to fix even when the reviewer asked for a fix
      if (!hasMustFix(review)) return "done";
      let signals = await stuck(run, review);
      // with nobody to escalate to, or with loop.stuck_on_same_failures off, the same tests failing is only said; the
      // fix rounds carry on as before
      if ((!run.agents.escalation || !run.config.loop.stuck_on_same_failures) && signals.includes(SAME_TESTS_FAILING)) {
        run.log(`[test] the same tests failed again: ${failingNames(current(run).tests ?? {}).join(", ")}`);
        signals = signals.filter((s) => s !== SAME_TESTS_FAILING);
      }
      if (signals.length) return escalate(run, `stuck: ${signals.join(", ")}`, "test");
      if (fixesUsed(run) < run.config.loop.max_fix_rounds) return "fix";
      return escalate(run, "no fix rounds left", "test");
    }
    case "escalate":
      return escalate(run, "the reviewer asked for escalation", "test");
    case "replan":
      if (status.replans < 1) {
        status.replans++;
        run.log(`[replan] ${issues(review) || review.summary}`);
        return "plan";
      }
      throw new Stop(`the reviewer asked to replan a second time: ${issues(review) || review.summary}`, "test");
    case "ask_human":
      throw new Stop(`the reviewer asks for a human: ${review.summary}`, "test");
  }
}

/**
 * Same acceptance rule as a normal round. Anything else goes to the next escalation entry, when the list has one, which
 * carries on from this tree with this review; after the last entry it is for the human.
 */
function decideFinal(run: Run, review: Review): Step {
  if (accepts(review)) return "done";
  const { status } = run;
  const index = status.escalation_index ?? 0;
  const next = index + 1 < run.config.escalations.length ? run.escalationAgent(index + 1) : null;
  if (next) {
    status.escalation_index = index + 1;
    run.agents.escalation = next;
    run.log(`[escalate] trying the next escalation agent: ${next.name}`);
    return "escalate";
  }
  const times = index + 1;
  throw new Stop(
    times === 1
      ? `escalated, and the final review still says ${review.verdict}: ${review.summary}`
      : `escalated ${times} times, and the last final review still says ${review.verdict}: ${review.summary}`,
    "test",
  );
}

/** The round an escalation entry leaves: `escalate` for the first, `escalate-2`, `escalate-3`… after it. */
const escalationLabel = (index: number): string => (index === 0 ? "escalate" : `escalate-${index + 1}`);
const isEscalationLabel = (label: string | undefined): boolean => label !== undefined && /^escalate(-\d+)?$/.test(label);

function escalate(run: Run, why: string, resumeAt: Step): Step {
  if (!run.agents.escalation) throw new Stop(`${why}; no escalation agent is configured`, resumeAt);
  run.log(`[escalate] ${why}`);
  return "escalate";
}

/** Stuck signals against the previous round under the same plan. */
async function stuck(run: Run, review: Review): Promise<string[]> {
  if (fixesUsed(run) === 0) return [];
  const cur = current(run);
  const prev = (run.status.rounds ?? []).find((r) => r.round === run.status.round - 1);
  if (!prev?.diff_sha || !cur.diff_sha) return [];
  return stuckSignals(
    { diff: prev.diff_sha, tests: await testResult(run.dir, prev), review: await readReview(run.dir, prev.round) },
    { diff: cur.diff_sha, tests: await testResult(run.dir, cur), review },
  );
}

// ---- helpers ------------------------------------------------------------------------------------

async function save(run: Run): Promise<void> {
  run.status.updated_at = new Date().toISOString();
  await writeStatus(run.dir, run.status);
}

function reset(status: Status, before: Status): void {
  for (const k of Object.keys(status)) delete (status as Record<string, unknown>)[k];
  Object.assign(status, before);
}

/**
 * For the read-only guard: a planner or reviewer that wrote files had them put back, so its session remembers edits
 * that are gone and goes. The guard's Stop is not reset, and end() saves the status with the session dropped.
 */
const dropOwnSession = (run: Run, role: "planner" | "reviewer") => () => dropSessions(run.status, [role]);

/** The snapshot of `label` in each member, by name. */
const refs = (run: Run, label: string) => labelRefs(run.status, label);

/** What changed in every member since the snapshot `label`, as the reviewer reads it. */
const diffAt = (run: Run, label: string) => diffMembers(run.members, refs(run, label));

/** Snapshots every member under `label`; returns the ref name status.snapshots keeps (the same in every member repo). */
async function snap(run: Run, label: string): Promise<string> {
  const shas = await snapshotMembers(run.members, run.status.id, label);
  for (const m of run.status.members ?? []) m.snapshots[label] = shas[m.name]!;
  return snapshotRef(run.status.id, label);
}

/** HEAD and branch each member's tree must keep, in member order. */
function heads(run: Run): Array<Status["head"]> {
  return run.status.members ? run.status.members.map((m) => m.head) : [run.status.head];
}

function agentName(run: Run, role: RoleName): string {
  return run.agents[role]?.name ?? "none";
}

function current(run: Run): RoundRecord {
  const rec = (run.status.rounds ?? []).find((r) => r.round === run.status.round);
  if (!rec) throw new Error(`run ${run.status.id} has no record of round ${run.status.round}`);
  return rec;
}

function lastReviewRound(run: Run): number {
  const n = run.status.last_review_round;
  if (!n) throw new Error(`run ${run.status.id} has no review to fix`);
  return n;
}

/** Fix rounds used under the current plan: rounds since its build. */
function fixesUsed(run: Run): number {
  const build = [...(run.status.rounds ?? [])].reverse().find((r) => r.label.startsWith("build"));
  return build ? run.status.round - build.round : 0;
}

async function newRound(run: Run, label: string): Promise<void> {
  const { status } = run;
  status.snapshots[label] = await snap(run, label);
  status.round++;
  (status.rounds ??= []).push({ round: status.round, label });
  status.label = label;
}

/**
 * In a workspace run, says once per edit step what an agent left at the top of the working folder, outside every
 * member: no snapshot or patch carries it, so it is lost when the run ends. The reviewer is told too.
 */
async function warnStrays(run: Run): Promise<void> {
  if (!run.ctx.workspace) return;
  const strays = await strayEntries(run.root, run.members);
  if (strays.length) run.log(`warning: ${strays.join(", ")} at the top of ${run.root} ${strays.length > 1 ? "are" : "is"} in no repo, so no patch carries ${strays.length > 1 ? "them" : "it"}`);
}

async function unchanged(run: Run): Promise<boolean> {
  return (await diffAt(run, run.status.label ?? "start")) === "";
}

/**
 * An implementer whose answer held no edits that could be applied hands its step to the escalation agent, when there
 * is one: another model may well manage it. Anything else that failed (the endpoint unreachable, a timeout, an HTTP
 * error, a missing program) is for the person to fix and still ends the run; escalating would only cost money. The
 * escalation path runs once per run, as for any other escalation: its final review settles the run.
 */
async function handOver(run: Run, res: AgentResult): Promise<boolean> {
  if (res.ok || !res.unusable || !run.agents.escalation) return false;
  if (run.signal?.aborted) throw new Aborted();
  await assertMembersUnmoved(run.members, heads(run), "implementer", treeOpts(run));
  run.status.handed_over = failureCause(res);
  run.log(`[${run.status.step}] the implementer's edits couldn't be applied; handing this to ${agentName(run, "escalation")}`);
  return true;
}

/** A failed agent ends the run in error (exit 1); `resume` runs the step again. */
async function checkAgent(run: Run, role: RoleName, res: AgentResult): Promise<void> {
  if (run.signal?.aborted) throw new Aborted();
  await assertMembersUnmoved(run.members, heads(run), role, treeOpts(run));
  if (!res.ok) throw agentFailure(role, res);
}

/**
 * What changed since the tree the reviewer last reviewed, for a reviewer that keeps its session; undefined when it
 * doesn't, or when there is no earlier review to compare with.
 */
async function sinceLastReview(run: Run): Promise<string | undefined> {
  const { status } = run;
  const agent = run.agents.reviewer;
  const last = status.last_review_round;
  if (!agent || !chains(run.config, "reviewer", agent) || !last || last >= status.round) return undefined;
  const label = (status.rounds ?? []).find((r) => r.round === last)?.label;
  return label ? diffAt(run, label) : undefined;
}

/**
 * After a fresh final review, its verdict is the one acted on: it takes the round's place in findings-<n>.json and
 * round-<n>.md, which every later step reads, and the chained review it overruled is kept as findings-<n>-chained.json.
 */
async function actOnFinal(dir: string, round: number): Promise<void> {
  for (const [name, ext] of [["findings", "json"], ["round", "md"]] as const) {
    await rename(join(dir, `${name}-${round}.${ext}`), join(dir, `${name}-${round}-chained.${ext}`));
    await copyFile(join(dir, `${name}-${round}-final.${ext}`), join(dir, `${name}-${round}.${ext}`));
  }
}

/** The review before this round, when this round answers it: a fix or the escalation. */
async function previousReview(run: Run): Promise<Review | undefined> {
  const { status } = run;
  const n = status.round - 1;
  if (n < 1 || !(fixesUsed(run) > 0 || isEscalationLabel(status.label))) return undefined;
  return readReviewIfAny(run.dir, n);
}

function issues(r: Review): string {
  return [...r.prompt_issues.map((i) => `- Prompt: ${i}`), ...r.plan_issues.map((i) => `- Plan: ${i}`)].join("\n");
}
