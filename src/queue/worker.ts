import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { loadConfig, loadWorkspaceConfig } from "../config/load.js";
import { unattendedLoginLines } from "../config/auth.js";
import { NAME } from "../constants.js";
import { ensureExcludes } from "../git/git.js";
import { localTime } from "../loop/finish.js";
import { dayCapReached } from "../cost/limits.js";
import { money } from "../cost/summary.js";
import { resumeLoop, runLoop, type LoopOptions } from "../loop/orchestrator.js";
import { RunRefused } from "../run/refused.js";
import { LockError, ParallelLimitError, liveWorktreeRunsIn, lockFileIn, lockHeld, newRunId, runDirIn, takeLock, type Status } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { workspaceArg } from "../util/shell.js";
import { claimQueued, finishQueued, headline, itemFiles, listQueued, markRunning, queueDir, queueLabel, stateOf, unclaimQueued, type QueueItem, type QueuePlace } from "./store.js";

/** `workspace`: work the workspace's queue (`<stateDir>/queue/`), each item a workspace run; `root` is then the workspace folder. */
export type WorkOptions = { signal?: AbortSignal; log?: (m: string) => void; agents?: LoopOptions["agents"]; workspace?: Workspace };

/** How often the worker looks again: for a free slot, for prompts added while it works, after a lost race for a slot. */
const RETRY_MS = 2000;

/** How long the worker waits after a usage limit whose tool didn't say when it resets. */
export const LIMIT_WAIT_MS = 30 * 60_000;
/** Usage-limit pauses in a row, with no run finishing in between, after which the worker gives up. */
const PAUSES_TO_STOP = 3;

type Outcome = { item: QueueItem; runId: string; state: Status["state"] | "not started"; exitCode: 0 | 1 | 3; reason?: string; resetsAt?: string };

/** What a run ended as, for the worker. */
const outcomeOf = (item: QueueItem, runId: string, r: { exitCode: 0 | 1 | 3; status: Status }): Outcome => ({
  item, runId, state: r.status.state, exitCode: r.exitCode,
  ...(r.status.reason ? { reason: r.status.reason } : {}),
  ...(r.status.paused?.resetsAt ? { resetsAt: r.status.paused.resetsAt } : {}),
});

/** The short tag that tells concurrent runs' lines apart: the last four characters of the run id. */
const tagOf = (runId: string) => `[${runId.slice(-4)}]`;

/** A promise that resolves the next time `fire` is called; each fire hands out a fresh one. */
function pulse(): { readonly next: Promise<void>; fire(): void } {
  let resolve!: () => void;
  let next = new Promise<void>((r) => (resolve = r));
  return {
    get next() {
      return next;
    },
    fire() {
      resolve();
      next = new Promise<void>((r) => (resolve = r));
    },
  };
}

/**
 * Resolves when `event` does, after `ms` (null: no timeout), or at once when `signal` aborts. The timer and the
 * abort listener go as soon as it resolves, so nothing outlives the worker.
 */
function waitFor(event: Promise<void>, ms: number | null, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    let t: NodeJS.Timeout | undefined;
    const done = () => {
      if (t) clearTimeout(t);
      signal.removeEventListener("abort", done);
      resolve();
    };
    if (ms !== null) t = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    void event.then(done, done);
  });
}

const recorded = (place: QueuePlace, runId: string) => existsSync(join(runDirIn(stateOf(place), runId), "status.json"));

/**
 * Runs the queue: holds `.pairloop/queue/worker.lock` (a second worker is refused), takes waiting items oldest first
 * and starts each as a worktree run, all in this process, while fewer than parallel.max worktree runs are live
 * (its own and any other process's). Returns when no item is waiting and nothing runs: 0 when every run was
 * accepted, 3 when any stopped for the human, 1 when any failed, the signal aborted or the worker itself failed.
 * On abort, or an error of its own, it starts nothing more, cuts its runs short and waits for them to end
 * interrupted before it lets go of anything; waiting items stay queued.
 *
 * An item is claimed when its run is about to start and leaves the queue once that run is recorded (the run folder
 * has a status), whatever the outcome: the run is resumable from there. An item whose run couldn't begin goes back
 * to waiting and is skipped until the next worker, so a broken worktree.setup doesn't eat the queue.
 *
 * A run that ends paused (a tool's plan hit its usage limit) holds the queue: no new item starts until the limit
 * resets (LIMIT_WAIT_MS when the tool didn't say when), runs already going carry on, and then the paused runs are
 * resumed before any new item. Runs that pause while the queue is already held wait for the same reset. After
 * PAUSES_TO_STOP holds in a row with no run finishing in between, the worker starts nothing more and ends once its
 * runs do; the paused runs stay paused.
 *
 * Before it starts or resumes anything the worker checks today's spend against limits.day_usd. At the cap it starts
 * nothing more, says so once, ends once its runs do (exit 3), and every item left stays waiting.
 */
export async function workQueue(root: string, opts: WorkOptions = {}): Promise<number> {
  const log = opts.log ?? (() => {});
  const ws = opts.workspace;
  // the queue, its runs and their locks: the project's .pairloop, or the workspace's state folder
  const place: QueuePlace = ws ?? root;
  const state = stateOf(place);
  const config = ws ? await loadWorkspaceConfig(ws) : await loadConfig(root);
  const max = config.parallel.max;
  // said once for the whole worker, before it takes the lock or any item
  const login = unattendedLoginLines(config);
  if (login.refuse) throw new RunRefused(login.lines.join("\n"));
  for (const l of login.lines) log(`queue: ${l}`);
  await mkdir(queueDir(place), { recursive: true });
  const lockPath = join(queueDir(place), "worker.lock");
  let release: () => Promise<void>;
  try {
    release = await takeLock(lockPath, "queue-worker");
  } catch (e) {
    if (e instanceof LockError) {
      throw new RunRefused(ws ? `another queue worker is already running in this workspace; ${NAME} runs one worker per workspace` : `another queue worker is already running in this project; ${NAME} runs one worker per repo`);
    }
    throw e;
  }
  // the runs listen to this one: the caller's abort and the worker's own failure both end them
  const ac = new AbortController();
  const signal = ac.signal;
  const forward = () => ac.abort();
  if (opts.signal?.aborted) ac.abort();
  opts.signal?.addEventListener("abort", forward, { once: true });
  /** Items this worker has claimed, by item id, with the run id each runs as. */
  const claimed = new Map<string, QueueItem & { run_id: string }>();
  const onExit = () => abandonSync(place, lockPath, claimed);
  process.on("exit", onExit);
  const inflight = new Map<string, Promise<void>>();
  try {
    // once here, so the runs started together don't each append the same lines; a workspace run writes no excludes
    if (!ws) await ensureExcludes(root);
    await recover(place, log, workspaceArg(ws?.file));
    const skip = new Set<string>();
    const used = new Set<string>();
    const outcomes: Outcome[] = [];
    const ended = pulse();
    const noted = new Set<string>();
    const list = () =>
      listQueued(place, {
        onSkip: (name, why) => {
          if (noted.has(name)) return;
          noted.add(name);
          log(`queue: skipped ${queueLabel(place)}/${name}: ${why}`);
        },
      });
    let retryAt = 0;
    let fullNoted = false;
    /** Paused runs to resume once the hold ends, oldest first. */
    const paused: Array<{ item: QueueItem; runId: string }> = [];
    /** No new item or resume starts before this time (ms); 0 when the queue isn't held. */
    let holdUntil = 0;
    let pausesInRow = 0;
    let gaveUp = false;
    /** Today's spend reached the day cap: nothing more starts, and the items left wait for another day or a higher cap. */
    let capped = false;
    const wsArg = workspaceArg(ws?.file);

    /** Keeps a run's latest outcome (a resumed run replaces its pause), says it, and holds the queue on a pause. */
    const settle = (o: Outcome) => {
      const at = outcomes.findIndex((x) => x.runId === o.runId);
      if (at >= 0) outcomes.splice(at, 1);
      outcomes.push(o);
      log(`${tagOf(o.runId)} ${endLine(o, wsArg)}`);
      if (o.state !== "paused") {
        if (o.state !== "not started") pausesInRow = 0;
        return;
      }
      paused.push({ item: o.item, runId: o.runId });
      const reset = o.resetsAt ? Date.parse(o.resetsAt) : NaN;
      const until = Number.isFinite(reset) ? Math.max(reset, Date.now()) : Date.now() + LIMIT_WAIT_MS;
      // a run pausing while the queue already waits hit the same limit: it waits for the same reset, and isn't another pause in a row
      const fresh = Date.now() >= holdUntil;
      holdUntil = Math.max(holdUntil, until);
      if (!fresh || gaveUp) return;
      if (++pausesInRow >= PAUSES_TO_STOP) {
        gaveUp = true;
        log(`queue: stopped after three usage-limit pauses in a row; the paused runs are listed in ${NAME} runs${wsArg}`);
        return;
      }
      log(`queue: starting nothing new until ${localTime(new Date(holdUntil).toISOString())}${o.resetsAt ? "" : " (the tool didn't say when its limit resets)"}; then ${o.runId} resumes first`);
    };

    /** A run id no run folder, lock or earlier run of this worker has. */
    const freshId = () => {
      let id = newRunId();
      while (used.has(id) || existsSync(runDirIn(state, id)) || existsSync(lockFileIn(state, id, true))) id = newRunId();
      used.add(id);
      return id;
    };

    const runItem = async (item: QueueItem, runId: string): Promise<void> => {
      const tag = tagOf(runId);
      claimed.set(item.id, { ...item, run_id: runId });
      let outcome: Outcome | null = null;
      let lostSlot = false;
      try {
        const r = await runLoop(root, item.prompt, {
          worktree: true, runId, signal,
          ...(ws ? { workspace: ws } : {}),
          log: (m) => log(m.split("\n").map((l) => `${tag} ${l}`).join("\n")),
          // the run holds its slot: only now does the item name it, and only now has it started
          onStart: async () => {
            await markRunning(place, item, runId);
            log(`${tag} started ${runId}: ${headline(item.prompt, 60)}`);
          },
          ...(opts.agents ? { agents: opts.agents } : {}),
        });
        outcome = outcomeOf(item, runId, r);
      } catch (e) {
        // another process took the last slot between our count and the run's lock: not this item's fault
        if (e instanceof ParallelLimitError) lostSlot = true;
        else outcome = { item, runId, state: "not started", exitCode: 1, reason: e instanceof Error ? e.message : String(e) };
      }
      try {
        if (recorded(place, runId)) {
          await finishQueued(place, item.id);
          if (outcome?.state === "not started") outcome = { ...outcome, state: "error" };
        } else {
          await unclaimQueued(place, item);
          if (!lostSlot) skip.add(item.id);
        }
      } catch (e) {
        log(`${tag} could not update queue item ${item.id}: ${e instanceof Error ? e.message : String(e)}`);
      } finally {
        claimed.delete(item.id);
      }
      if (lostSlot) {
        retryAt = Date.now() + RETRY_MS + Math.floor(Math.random() * 500);
      } else if (!outcome || (outcome.state === "not started" && signal.aborted)) {
        log(`${tag} not started (stopping); ${item.id} stays in the queue`);
      } else {
        settle(outcome);
      }
    };

    /** Resumes a run that paused at a usage limit, now that the limit should have reset. */
    const resumeItem = async (item: QueueItem, runId: string): Promise<void> => {
      const tag = tagOf(runId);
      log(`${tag} resuming ${runId} after its usage limit`);
      try {
        const r = await resumeLoop(root, runId, {
          signal,
          ...(ws ? { workspace: ws } : {}),
          log: (m) => log(m.split("\n").map((l) => `${tag} ${l}`).join("\n")),
          ...(opts.agents ? { agents: opts.agents } : {}),
        });
        settle(outcomeOf(item, runId, r));
      } catch (e) {
        if (e instanceof ParallelLimitError) {
          // another process took the last slot: it resumes when one frees
          paused.unshift({ item, runId });
          retryAt = Date.now() + RETRY_MS + Math.floor(Math.random() * 500);
          return;
        }
        log(`${tag} could not resume ${runId}: ${e instanceof Error ? e.message : String(e)}; ${NAME} resume ${runId}${wsArg} continues it`);
      }
    };

    /** Starts `work` in a slot; its end wakes the loop. */
    const occupy = (key: string, work: Promise<void>) => {
      inflight.set(
        key,
        work.finally(() => {
          inflight.delete(key);
          ended.fire();
        }),
      );
    };

    let failure: unknown = null;
    try {
      while (!signal.aborted) {
        if (gaveUp || capped) {
          // nothing more starts; the runs going carry on to their end
          if (inflight.size === 0) break;
          await waitFor(ended.next, null, signal);
          continue;
        }
        if (Date.now() < holdUntil) {
          // a usage limit holds the queue; a run ending (perhaps paused too) wakes the loop early. At most an hour at a
          // time: a timer longer than about 24 days would fire at once.
          await waitFor(ended.next, Math.min(holdUntil - Date.now(), 60 * 60_000), signal);
          continue;
        }
        const waiting = paused.length ? [] : (await list()).filter((i) => i.state === "waiting" && !skip.has(i.id));
        if (waiting.length === 0 && paused.length === 0 && inflight.size === 0) break;
        if ((paused.length > 0 || waiting.length > 0) && inflight.size < max) {
          // other processes' worktree runs count too; ours that haven't taken their lock yet are in inflight
          const others = (await liveWorktreeRunsIn(state)).filter((id) => !used.has(id));
          if (others.length + inflight.size < max && Date.now() >= retryAt) {
            // at the day cap a run could make no call: it would only pay for its setup and leave the queue
            const day = await dayCapReached(config, state);
            if (day) {
              capped = true;
              log(`queue: stopped: today's spend cap is reached (${money(day.spent)} of the ${money(day.limit)} day cap); raise limits.day_usd or run the queue tomorrow`);
              continue;
            }
            // a run that ended while we looked may have started a hold, or the last pause in a row
            if (gaveUp || Date.now() < holdUntil) continue;
            // the paused runs go before any new item
            const next = paused.shift();
            if (next) {
              occupy(`resume ${next.runId}`, resumeItem(next.item, next.runId));
              continue;
            }
            const item = await claimQueued(place, waiting[0]!);
            if (item && (gaveUp || Date.now() < holdUntil)) {
              // the hold began while the item was being claimed: it waits with the rest
              await unclaimQueued(place, item);
              continue;
            }
            if (item) {
              fullNoted = false;
              const runId = freshId();
              occupy(item.id, runItem(item, runId));
            }
            continue;
          }
          if (others.length + inflight.size >= max && !fullNoted) {
            fullNoted = true;
            log(`queue: waiting for a free slot: ${others.length} other worktree run${others.length === 1 ? " is" : "s are"} running (parallel.max is ${max}): ${others.join(", ")}`);
          }
        }
        // a run ending frees a slot; otherwise look again soon, for a slot elsewhere or prompts added meanwhile
        await waitFor(ended.next, inflight.size >= max ? null : RETRY_MS, signal);
      }
    } catch (e) {
      failure = e;
      log(`queue: ${e instanceof Error ? e.message : String(e)}; stopping the runs in progress`);
      ac.abort();
    }
    await Promise.allSettled(inflight.values());

    const left = (await list().catch(() => [] as QueueItem[])).filter((i) => i.state === "waiting").length;
    const stopped = signal.aborted;
    for (const line of recap(outcomes, left, stopped || gaveUp || capped)) log(line);
    if (failure !== null || stopped || outcomes.some((o) => o.exitCode === 1)) return 1;
    // a queue the day cap stopped needs the human, like a run stopped for them
    return capped || outcomes.some((o) => o.exitCode === 3) ? 3 : 0;
  } finally {
    // nothing is let go while one of our runs is still going
    await Promise.allSettled(inflight.values());
    opts.signal?.removeEventListener("abort", forward);
    process.off("exit", onExit);
    await release();
  }
}

/** `wsArg`: the ` --workspace <file>` every command in the line needs, or "" for a project's queue. */
function endLine(o: Outcome, wsArg: string): string {
  const why = o.reason ? `: ${o.reason.split("\n")[0]}` : "";
  switch (o.state) {
    case "accepted":
      return `${o.runId} accepted; ${NAME} apply ${o.runId}${wsArg} takes the result`;
    case "stopped":
      return `${o.runId} stopped for you${why}`;
    case "interrupted":
      return `${o.runId} interrupted; ${NAME} resume ${o.runId}${wsArg} continues it`;
    case "not started":
      return `${o.runId} could not start${why}; ${o.item.id} stays in the queue`;
    default:
      return `${o.runId} ${o.state}${why}`;
  }
}

/** One line per run this worker started, then the tally. */
function recap(outcomes: Outcome[], waiting: number, aborted: boolean): string[] {
  const left = waiting ? `; ${waiting} item${waiting === 1 ? "" : "s"} still waiting` : "";
  if (outcomes.length === 0) return [aborted ? `Queue stopped before any run began${left}.` : `The queue is empty.`];
  const counts = new Map<string, number>();
  for (const o of outcomes) counts.set(o.state, (counts.get(o.state) ?? 0) + 1);
  const tally = [...counts].map(([s, n]) => `${n} ${s === "stopped" ? "stopped for you" : s}`).join(", ");
  return [
    `${aborted ? "Queue stopped" : "Queue done"}: ${outcomes.length} run${outcomes.length === 1 ? "" : "s"}, ${tally}${left}.`,
    ...outcomes.map((o) => `  ${o.runId}  ${o.state.padEnd(11)}  ${headline(o.item.prompt, 60)}`),
  ];
}

/**
 * Items left `running` by a worker that died. One whose run still holds a live lock is left alone; one whose run
 * was recorded leaves the queue (the run is resumable, and running the prompt again would pay twice); one whose
 * run never began waits again.
 */
async function recover(root: QueuePlace, log: (m: string) => void, wsArg: string): Promise<void> {
  for (const item of await listQueued(root)) {
    if (item.state !== "running") continue;
    if (item.run_id && (await lockHeld(lockFileIn(stateOf(root), item.run_id, true)))) {
      log(`queue: ${item.id} is still running as ${item.run_id}; left as it is`);
    } else if (item.run_id && recorded(root, item.run_id)) {
      await finishQueued(root, item.id);
      log(`queue: ${item.id} ran as ${item.run_id}, which stopped with its worker; ${NAME} resume ${item.run_id}${wsArg} continues it`);
    } else {
      await unclaimQueued(root, item);
      log(`queue: ${item.id} was claimed by a worker that stopped before its run began; it waits again`);
    }
  }
}

/**
 * Hard exit (second Ctrl-C, closed terminal): the same rule as a normal end, done synchronously. An item whose
 * run is recorded leaves the queue (the active-run registry has just saved that run as interrupted); any other
 * claimed item goes back to waiting. Then the worker lock goes.
 */
function abandonSync(root: QueuePlace, lockPath: string, claimed: Map<string, QueueItem & { run_id: string }>): void {
  for (const item of claimed.values()) {
    try {
      const files = itemFiles(root, item.id);
      if (recorded(root, item.run_id)) {
        rmSync(files.running, { force: true });
      } else {
        const tmp = `${files.running}.${process.pid}.tmp`;
        writeFileSync(tmp, JSON.stringify({ prompt: item.prompt, added_at: item.added_at, state: "waiting" }, null, 2));
        renameSync(tmp, files.running);
        renameSync(files.running, files.waiting);
      }
    } catch {
      /* best effort: the process is going away */
    }
  }
  claimed.clear();
  try {
    const held = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
    if (held.pid === process.pid) rmSync(lockPath, { force: true });
  } catch {
    /* no lock, or not ours */
  }
}
