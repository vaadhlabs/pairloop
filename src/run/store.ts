import { mkdir, readFile, writeFile, rename, rm, readdir, appendFile, link, stat } from "node:fs/promises";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { DIR } from "../constants.js";
import { DEFAULTS } from "../config/schema.js";
import { writeAtomic } from "../util/fs.js";
import type { RunCost } from "../cost/summary.js";

export type Step =
  | "plan" | "gate" | "build" | "test" | "review" | "fix" | "escalate" | "final_review" | "done";

export type Status = {
  id: string;
  prompt: string;
  /**
   * applied and discarded end a worktree run: its patch went into the project, or the user dropped it. paused: a
   * tool's plan hit its usage limit, and `resume` runs the same step again once it resets.
   */
  state: "running" | "accepted" | "stopped" | "paused" | "interrupted" | "error" | "applied" | "discarded";
  reason?: string;
  step: Step;
  round: number;
  replans: number;
  verdicts: string[];
  snapshots: Record<string, string>;
  started_at: string;
  updated_at: string;
  base_ref: string;
  /** HEAD and the checked-out branch when the run started or last resumed; an agent must not move either. */
  head?: { commit: string; branch: string | null };
  /** Snapshot label whose tree matches the working tree between steps: start, build, fix-<n> or escalate. */
  label?: string;
  /** Round number of the last finished review; its findings are in findings-<n>.json. */
  last_review_round?: number;
  /** One entry per build, fix or escalation, in order. */
  rounds?: RoundRecord[];
  /** Findings of the last review whose check couldn't settle them (missing, not allowed, didn't run, timed out). */
  unverified?: Array<{ id: string; title: string }>;
  /** A worktree run: the absolute path of its worktree, where every agent, test and snapshot works. */
  worktree?: string;
  /** Folders linked into the worktree from the project (worktree.link); never part of a snapshot, diff or result.patch. */
  links?: string[];
  /** A workspace run: the `.code-workspace` file it belongs to. `worktree` is then the folder holding the member worktrees. */
  workspace?: string;
  /** A workspace run's member repos, in folder order. Single-repo runs have none. */
  members?: MemberStatus[];
  /**
   * The tests on the unchanged tree, run once before the first step of a new run (tests.baseline). Left out by a run
   * from before 0.1.2, or when there was nothing to run.
   */
  baseline?: TestCounts;
  /**
   * Why the implementer's build or fix went to the escalation agent instead: its edits couldn't be applied. The
   * escalation prompt says so.
   */
  handed_over?: string;
  /**
   * The escalation entry the run is on, counted from 0: an index into the escalation list. Left out until the run
   * first escalates; each final review that doesn't settle the run moves it to the next entry, when there is one.
   */
  escalation_index?: number;
  /**
   * Why the escalation entry before the current one failed, when the run moved past it to this one. The escalation
   * prompt says so; it goes once the current entry has made its round.
   */
  escalation_failed?: string;
  /** What the reviews left for the person rather than the implementer, by title; printed at the end of the run. */
  notes?: Array<{ title: string; detail: string }>;
  /** A new run that hasn't checked its tests on the unchanged tree yet; its next step does that first. */
  baseline_due?: true;
  /**
   * The tests before any change couldn't run (a missing program, package or test script), as opposed to tests that ran
   * and failed. Such a run stops unless started with --allow-failing-tests.
   */
  baseline_environment?: true;
  /**
   * The run carries on when the tests can't run before any change (--allow-failing-tests); the tests then never gate.
   * Tests that ran and failed before the change carry on without it and still gate.
   */
  allow_failing_tests?: true;
  /** What the run cost, written when it ends. A run from before the cost line has none; its log still has the figures. */
  cost?: RunCost;
  /** A workspace run applied member by member: the members whose patch is already in their repo's working tree. */
  applied?: string[];
  /**
   * The session each chaining role carries across the run (sessions: chain). Left out when no role chains. A role's
   * entry goes when pairloop changes the files behind its back, so its next call starts a new session.
   */
  sessions?: { planner?: string; implementer?: string; reviewer?: string };
  /** A paused run: the role whose tool hit its plan's usage limit, what the tool said, and when it resets (ISO) when it said. */
  paused?: { role: string; message: string; resetsAt?: string };
};

/** One member of a workspace run. */
export type MemberStatus = {
  name: string;
  repo: string;
  /** Its worktree, inside the run's folder of worktrees. */
  worktree: string;
  /** Folders linked into the worktree from the member repo; never part of a snapshot, diff or patch. */
  links: string[];
  /** Snapshot label to commit, stored in the member repo under the ref `snapshots[label]` names. */
  snapshots: Record<string, string>;
  /** The member's HEAD when the run started. */
  base_ref: string;
  /** HEAD and branch of its worktree when the run started or last resumed; an agent must not move either. */
  head: { commit: string; branch: string | null };
};

export type TestCounts = {
  ran: boolean;
  exitCode: number | null;
  passed: number | null;
  failed: number | null;
  timedOut: boolean;
  /** They failed because they couldn't run (a missing program, package or test script); left out otherwise. */
  environment?: true;
  /** Names of the failing tests, when any were found; the next round's stuck check compares them. */
  failing?: string[];
  /** A workspace run's counts per member that has a test command; the totals above add them up. */
  members?: Array<{ name: string; command: string; exitCode: number | null; passed: number | null; failed: number | null; timedOut: boolean; environment?: true; failing?: string[] }>;
};

/**
 * What a round produced: its snapshot label, its test result and a hash of the diff its review saw. An escalation
 * round also names the agent that made it.
 */
export type RoundRecord = { round: number; label: string; tests?: TestCounts; diff_sha?: string; agent?: string };

export type LogEntry = {
  role: string;
  agent: string;
  step: Step;
  started: string;
  ended: string;
  exit: number | null;
  /** The model the call used, when known. */
  model?: string;
  /** Tokens the call used; a kind the tool didn't report is null. Left out when the tool reported none. */
  tokens?: { input: number | null; cache_write: number | null; cache_read: number | null; output: number | null };
  /** What the call would cost at list price (the tool's own figure, or tokens at the price table). */
  cost_usd?: number | null;
  /** What the call cost in cash: 0 on a subscription sign-in, the list price on an API key or a hosted endpoint. */
  cash_usd?: number | null;
  /** Where cost_usd came from. */
  priced?: "tool" | "table" | "local" | "unpriced";
  /** How the call used its role's session; left out when it had none. fell_back: the one to resume was gone. */
  session?: "new" | "resumed" | "fell_back";
  note?: string;
};

export class LockError extends Error {
  constructor(public readonly runId: string) {
    super(`another run is active: ${runId}`);
    this.name = "LockError";
  }
}

/** What a run id may look like; anything else is never a run (and never a path). */
export const RUN_ID = /^[\w-]+$/;

// A run's state folder is `<project>/.pairloop`, or a workspace's `.pairloop/ws-<stem>`; the `...In` functions take it.
const home = (root: string) => join(root, DIR);
const runsDir = (state: string) => join(state, "runs");
const lockPath = (state: string) => join(state, "lock");
const locksDir = (state: string) => join(state, "locks");

/** The run folder of `id` in a state folder. */
export const runDirIn = (state: string, id: string) => join(runsDir(state), id);

/** The run folder of `id` in the project. */
export const runDir = (root: string, id: string) => runDirIn(home(root), id);

/** The lock file a run holds in a state folder: `lock` for the project's own tree, `locks/<id>` for a worktree run. */
export const lockFileIn = (state: string, id: string, worktree: boolean) => (worktree ? join(locksDir(state), id) : lockPath(state));

/** The lock file a run holds: `.pairloop/lock` for the project's own tree, `.pairloop/locks/<id>` for a worktree run. */
export const lockFile = (root: string, id: string, worktree: boolean) => lockFileIn(home(root), id, worktree);

/** What every new run's status starts with: the baseline check still to do, and --allow-failing-tests when given. */
export function newRunMarks(allowFailingTests?: boolean): Pick<Status, "baseline_due" | "allow_failing_tests"> {
  return { baseline_due: true, ...(allowFailingTests ? { allow_failing_tests: true as const } : {}) };
}

export function newRunId(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${randomBytes(2).toString("hex")}`;
}

export async function createRun(root: string, prompt: string, id: string = newRunId()): Promise<{ id: string; dir: string }> {
  return createRunIn(home(root), prompt, id);
}

/** createRun in a state folder: a workspace run's folder is `<stateDir>/runs/<id>`. */
export async function createRunIn(state: string, prompt: string, id: string = newRunId()): Promise<{ id: string; dir: string }> {
  const dir = join(runsDir(state), id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "prompt.md"), prompt);
  return { id, dir };
}

export async function readStatus(dir: string): Promise<Status> {
  return JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status;
}

export async function writeStatus(dir: string, s: Status): Promise<void> {
  await writeAtomic(join(dir, "status.json"), JSON.stringify(s, null, 2));
}

export async function appendLog(dir: string, entry: LogEntry): Promise<void> {
  await appendFile(join(dir, "log.jsonl"), JSON.stringify(entry) + "\n");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

const GRACE_MS = 5000;

async function tryCreate(path: string, runId: string): Promise<boolean> {
  // Write the full content to a private file, then link it into place so the
  // lock never exists half-written. link() fails with EEXIST if a lock exists.
  const content = JSON.stringify({ pid: process.pid, runId });
  const tmp = `${path}.new-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmp, content);
  try {
    await link(tmp, path);
    return true;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EEXIST") return false;
    if (code !== "EPERM" && code !== "ENOTSUP" && code !== "EXDEV") throw e;
  } finally {
    await rm(tmp, { force: true });
  }
  // No hard links on this filesystem: an exclusive create. The lock can be seen empty for a moment;
  // readers treat an empty or unparsable lock as held until it is GRACE_MS old.
  try {
    await writeFile(path, content, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

async function readHeld(path: string): Promise<{ raw: string; pid?: number; runId?: string; ageMs: number } | null> {
  try {
    const [raw, st] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    let parsed: { pid?: number; runId?: string } = {};
    try {
      parsed = JSON.parse(raw);
    } catch {
      /* unparsable */
    }
    return { raw, pid: typeof parsed.pid === "number" ? parsed.pid : undefined, runId: parsed.runId, ageMs: Date.now() - st.mtimeMs };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

// Removes the lock only if it still holds the stale content we judged, and only
// one taker at a time, so a fresh lock created meanwhile is never deleted.
async function removeStale(path: string, raw: string): Promise<void> {
  const guard = `${path}.takeover`;
  try {
    await mkdir(guard);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    const st = await stat(guard).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 10 * GRACE_MS) await rm(guard, { recursive: true, force: true });
    return;
  }
  try {
    const now = await readHeld(path);
    if (now && now.raw === raw) await rm(path, { force: true });
  } finally {
    await rm(guard, { recursive: true, force: true });
  }
}

/** The worktree-run limit is reached; `running` holds the ids of the live worktree runs. */
export class ParallelLimitError extends Error {
  constructor(public readonly running: string[], public readonly max: number) {
    super(`${running.length} worktree run${running.length === 1 ? " is" : "s are"} already running (parallel.max is ${max}): ${running.join(", ")}. If none of them is running now, try again in a moment.`);
    this.name = "ParallelLimitError";
  }
}

/**
 * True while a live process holds the lock at `path` (a lock still being written counts as held). False when
 * there is no lock or its process is gone.
 */
export async function lockHeld(path: string): Promise<boolean> {
  const held = await readHeld(path);
  if (!held) return false;
  return held.pid === undefined ? held.ageMs < GRACE_MS : alive(held.pid);
}

/**
 * Creates the lock at `path` for `holder`, clearing a stale one first; throws LockError when a live process holds
 * it. Resolves to the release function.
 */
export async function takeLock(path: string, holder: string): Promise<() => Promise<void>> {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (await tryCreate(path, holder)) {
      return async () => {
        await rm(path, { force: true });
      };
    }
    const held = await readHeld(path);
    if (!held) continue; // released between our attempts
    if (held.pid === undefined) {
      // empty or unparsable: stale only once it has had time to be written
      if (held.ageMs < GRACE_MS) throw new LockError("unknown");
    } else if (alive(held.pid)) {
      throw new LockError(String(held.runId ?? "unknown"));
    }
    await removeStale(path, held.raw);
  }
  throw new Error(`could not acquire ${path}`);
}

/**
 * No opts: the lock on the project's own tree (`.pairloop/lock`), one holder at a time. `worktree: true`: this
 * run's own lock at `.pairloop/locks/<runId>`, refused with ParallelLimitError when `max` other live worktree
 * locks exist. Locks of dead processes are removed and never counted.
 */
export async function acquireLock(root: string, runId: string, opts?: { worktree?: boolean; max?: number }): Promise<() => Promise<void>> {
  return acquireLockIn(home(root), runId, opts);
}

/** acquireLock in a state folder: a workspace run's lock is `<stateDir>/locks/<id>`, counted against the workspace's parallel.max. */
export async function acquireLockIn(state: string, runId: string, opts?: { worktree?: boolean; max?: number }): Promise<() => Promise<void>> {
  if (!opts?.worktree) {
    await mkdir(state, { recursive: true });
    return takeLock(lockPath(state), runId);
  }
  if (!RUN_ID.test(runId)) throw new Error(`not a run id: ${runId}`);
  const dir = locksDir(state);
  await mkdir(dir, { recursive: true });
  const mine = join(dir, runId);
  const release = await takeLock(mine, runId);
  // Our own lock exists before anyone counts, so two racing runs can't both see room for themselves.
  const max = opts.max ?? DEFAULTS.parallel.max;
  const running: string[] = [];
  for (const name of (await readdir(dir)).sort()) {
    if (name === runId || !RUN_ID.test(name)) continue;
    const path = join(dir, name);
    const held = await readHeld(path);
    if (!held) continue;
    if (held.pid === undefined) {
      if (held.ageMs < GRACE_MS) running.push(name); // still being written
      else await removeStale(path, held.raw);
    } else if (alive(held.pid)) {
      running.push(held.runId ?? name);
    } else {
      await removeStale(path, held.raw);
    }
  }
  if (running.length >= max) {
    await release();
    throw new ParallelLimitError(running, max);
  }
  return release;
}

/** The ids of worktree runs holding a live lock in `.pairloop/locks/`, any process. Read-only: stale locks are left for acquireLock. */
export async function liveWorktreeRuns(root: string): Promise<string[]> {
  return liveWorktreeRunsIn(home(root));
}

/** liveWorktreeRuns in a state folder: a workspace's runs hold their locks in `<stateDir>/locks/`. */
export async function liveWorktreeRunsIn(state: string): Promise<string[]> {
  let names: string[];
  try {
    names = await readdir(locksDir(state));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const live: string[] = [];
  for (const name of names.sort()) {
    if (!RUN_ID.test(name)) continue;
    const held = await readHeld(join(locksDir(state), name));
    if (!held) continue;
    if (held.pid === undefined ? held.ageMs < GRACE_MS : alive(held.pid)) live.push(held.runId ?? name);
  }
  return live;
}

export async function latestRun(root: string): Promise<string | null> {
  return latestRunIn(home(root));
}

/** The newest run id in a state folder, or null. */
export async function latestRunIn(state: string): Promise<string | null> {
  let names: string[];
  try {
    names = await readdir(runsDir(state));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return names.sort().at(-1) ?? null;
}
