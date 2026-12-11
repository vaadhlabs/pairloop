import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rename, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { basename, join } from "node:path";
import { DIR } from "../constants.js";
import { RUN_ID, newRunId } from "../run/store.js";
import { writeAtomic } from "../util/fs.js";

/**
 * A prompt waiting in `.pairloop/queue/` (a workspace's: `<stateDir>/queue/`), or one a worker has claimed. A waiting item is `<id>.json`; claiming it is
 * an atomic rename to `<id>.running.json`, so the file name, not the text inside, says which state it is in.
 * A rename (rather than rewriting `state` under the worker lock) is used because the worker isn't the only one
 * who touches items: `queue remove` from another terminal or the settings page takes a waiting item the same
 * way, and of two renames of one file exactly one wins.
 */
export type QueueItem = { id: string; prompt: string; added_at: string; state: "waiting" | "running"; run_id?: string };

/**
 * Whose queue: a project root (its `.pairloop/queue/`), or a workspace (its `<stateDir>/queue/`). Every function here
 * takes either.
 */
export type QueuePlace = string | { stateDir: string };

/** The state folder a queue's runs and locks live in: `<root>/.pairloop`, or the workspace's state folder. */
export const stateOf = (place: QueuePlace) => (typeof place === "string" ? join(place, DIR) : place.stateDir);
export const queueDir = (place: QueuePlace) => join(stateOf(place), "queue");
/** The queue folder as the user sees it, relative to the project or workspace folder: `.pairloop/queue` or `.pairloop/ws-<stem>/queue`. */
export const queueLabel = (place: QueuePlace) => (typeof place === "string" ? `${DIR}/queue` : `${DIR}/${basename(place.stateDir)}/queue`);
const waitingFile = (root: QueuePlace, id: string) => join(queueDir(root), `${id}.json`);
const runningFile = (root: QueuePlace, id: string) => join(queueDir(root), `${id}.running.json`);
const ITEM_FILE = /^([\w-]+?)(\.running)?\.json$/;

async function readItem(file: string, id: string, state: QueueItem["state"]): Promise<QueueItem | null> {
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; // claimed or removed while we looked
    throw e;
  }
  const v = JSON.parse(raw) as Partial<QueueItem>;
  if (typeof v.prompt !== "string" || typeof v.added_at !== "string") throw new Error("it has no prompt or added_at");
  return { id, prompt: v.prompt, added_at: v.added_at, state, ...(state === "running" && typeof v.run_id === "string" ? { run_id: v.run_id } : {}) };
}

/**
 * Every item, waiting and running, oldest first. A file that can't be read as an item is skipped and handed to
 * `onSkip` (its name and why), so one bad file never stops `queue add`, `list` or the worker.
 */
export async function listQueued(root: QueuePlace, opts: { onSkip?: (name: string, why: string) => void } = {}): Promise<QueueItem[]> {
  let names: string[];
  try {
    names = await readdir(queueDir(root));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const items: QueueItem[] = [];
  for (const name of names) {
    const m = ITEM_FILE.exec(name);
    if (!m) continue; // worker.lock, temp files of an atomic write
    try {
      const item = await readItem(join(queueDir(root), name), m[1]!, m[2] ? "running" : "waiting");
      if (item) items.push(item);
    } catch (e) {
      opts.onSkip?.(name, e instanceof Error ? e.message : String(e));
    }
  }
  // ids carry the second they were made; added_at breaks ties within a second
  return items.sort((a, b) => (a.added_at === b.added_at ? cmp(a.id, b.id) : cmp(a.added_at, b.added_at)));
}

/** A prompt's first line, cut to fit one line of output. */
export function headline(prompt: string, width = 70): string {
  const first = prompt.trim().split(/\r?\n/)[0] ?? "";
  return first.length > width ? `${first.slice(0, width - 3)}...` : first;
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Adds a waiting item. Its id has the shape of a run id; its added_at is kept later than every item already
 * queued, so items added in the same millisecond still list in the order they were added.
 */
export async function addQueued(root: QueuePlace, prompt: string): Promise<QueueItem> {
  await mkdir(queueDir(root), { recursive: true });
  const latest = (await listQueued(root)).reduce((t, i) => Math.max(t, Date.parse(i.added_at) || 0), 0);
  const added_at = new Date(Math.max(Date.now(), latest + 1)).toISOString();
  let id = newRunId();
  // the same id drawn twice in one second: draw again
  while (existsSync(waitingFile(root, id)) || existsSync(runningFile(root, id))) id = newRunId();
  const file = waitingFile(root, id);
  await writeAtomic(file, JSON.stringify({ prompt, added_at, state: "waiting" }, null, 2));
  return { id, prompt, added_at, state: "waiting" };
}

/** Removes a waiting item. False when there is no waiting item by that id (none at all, or a running one). */
export async function removeQueued(root: QueuePlace, id: string): Promise<boolean> {
  if (!RUN_ID.test(id)) return false;
  const gone = `${waitingFile(root, id)}.removed-${randomBytes(4).toString("hex")}`;
  try {
    await rename(waitingFile(root, id), gone);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  await rm(gone, { force: true });
  return true;
}

/** Claims a waiting item for a worker. Null when it was removed or claimed meanwhile. */
export async function claimQueued(root: QueuePlace, item: QueueItem): Promise<QueueItem | null> {
  try {
    await rename(waitingFile(root, item.id), runningFile(root, item.id));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  return { ...item, state: "running" };
}

/** Records which run a claimed item is (about to be) running as. */
export async function markRunning(root: QueuePlace, item: QueueItem, runId: string): Promise<void> {
  await writeAtomic(runningFile(root, item.id), JSON.stringify({ prompt: item.prompt, added_at: item.added_at, state: "running", run_id: runId }, null, 2));
}

/** Puts a claimed item back to waiting: its text first, then the rename that makes it waiting. */
export async function unclaimQueued(root: QueuePlace, item: QueueItem): Promise<void> {
  await writeAtomic(runningFile(root, item.id), JSON.stringify({ prompt: item.prompt, added_at: item.added_at, state: "waiting" }, null, 2));
  await rename(runningFile(root, item.id), waitingFile(root, item.id));
}

/** Drops a claimed item: its run has ended, or is recorded and resumable. */
export async function finishQueued(root: QueuePlace, id: string): Promise<void> {
  await rm(runningFile(root, id), { force: true });
}

/** Paths for the worker's synchronous exit hook. */
export const itemFiles = (root: QueuePlace, id: string) => ({ waiting: waitingFile(root, id), running: runningFile(root, id) });
