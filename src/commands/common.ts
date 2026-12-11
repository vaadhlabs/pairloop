import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { ConfigError } from "../config/load.js";
import { NAME, DIR } from "../constants.js";
import { repoTopLevel } from "../git/git.js";
import { RunRefused } from "../loop/orchestrator.js";
import { LockError, ParallelLimitError, runDirIn } from "../run/store.js";
import { killAllGroups } from "../agents/groups.js";
import { abandonActiveRunSync } from "../run/active.js";
import { stderrLine, type ProgressSink } from "../loop/progress.js";

/** A problem the user can fix; the message is all they need. */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UserError";
  }
}

/** The project root: the top level of the repository the command was started in. */
export async function resolveRoot(cwd: string = process.cwd()): Promise<string> {
  const root = await repoTopLevel(cwd);
  if (!root) throw new UserError(`run ${NAME} inside a git repository`);
  await refuseOldDir(root);
  return root;
}

/** The line for a project that still has the folder from before the rename; the folder is never read, moved or removed. */
export const OLD_DIR_LINE = "this project still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
/** The same for a workspace member repo; the caller puts the member's name in front. */
export const OLD_MEMBER_LINE = "this repo still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
const OLD_DIR = ".relay";

const present = (p: string) => lstat(p).then(() => true, () => false);

/**
 * Refuses when `<base>/<DIR>/<sub>` is missing and the old folder holds `<sub>`: a project (no `sub`) or a
 * workspace state folder (`sub` = `ws-<stem>`) the user hasn't moved yet; a member repo passes its own `line`. Once the new folder exists the old one is
 * ignored.
 */
export async function refuseOldDir(base: string, sub = "", line = OLD_DIR_LINE): Promise<void> {
  if (await present(join(base, DIR, sub))) return;
  if (await present(join(base, OLD_DIR, sub))) throw new UserError(line);
}

/**
 * Where a run's log is, as an error line names it: `.pairloop/runs/<id>/log.jsonl` in the project, or the full path in
 * a workspace's state folder (the command may have been started anywhere).
 */
export const runLogPath = (runId: string, ws?: { stateDir: string }): string =>
  ws ? join(runDirIn(ws.stateDir, runId), "log.jsonl") : `${DIR}/runs/${runId}/log.jsonl`;

/** Prints an error the way the CLI reports it and returns the exit code. `log` is the run's log file (runLogPath), if a run began. */
export function reportError(err: unknown, log?: string | null): 1 {
  const message = err instanceof Error ? err.message : String(err);
  stderrLine(message);
  const expected = err instanceof ConfigError || err instanceof LockError || err instanceof ParallelLimitError || err instanceof RunRefused || err instanceof UserError;
  if (!expected && log) stderrLine(`see ${log}`);
  return 1;
}

/** Catches whatever a command throws and turns it into an exit code. */
export async function guard(fn: () => Promise<number>, log?: () => Promise<string | null>): Promise<number> {
  try {
    return await fn();
  } catch (err) {
    return reportError(err, log ? await log().catch(() => null) : null);
  }
}

/** Kills every agent and shell pairloop started, saves the active run as interrupted and frees the lock. Synchronous. */
export function hardStop(): void {
  killAllGroups();
  abandonActiveRunSync();
}

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Runs fn with an AbortSignal that SIGINT, SIGTERM and SIGHUP (terminal closed) trigger. The first signal asks
 * the loop to stop cleanly; a second one kills every agent at once, saves the run as interrupted and exits
 * with 130. Any other exit while fn runs also kills the agents first.
 */
export async function withInterrupt<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const ac = new AbortController();
  let hits = 0;
  const onSignal = () => {
    if (++hits > 1) {
      hardStop();
      process.exit(130);
      return;
    }
    try {
      stderrLine("Stopping after the current step is cut short; press Ctrl-C again to quit at once.");
    } catch {
      /* the terminal may be gone (SIGHUP) */
    }
    ac.abort();
  };
  for (const s of SIGNALS) process.on(s, onSignal);
  process.on("exit", hardStop);
  try {
    return await fn(ac.signal);
  } finally {
    for (const s of SIGNALS) process.off(s, onSignal);
    process.off("exit", hardStop);
  }
}

/** A run's live progress on the console: redrawn in place on a terminal, a plain line a minute when piped. */
export const consoleProgress = (): ProgressSink => (process.stdout.isTTY ? { tty: process.stdout } : { line: (m) => console.log(m) });
