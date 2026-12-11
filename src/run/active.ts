import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DIR } from "../constants.js";
import type { Status } from "./store.js";

/**
 * A run this process is driving, so a hard exit can still save it and free its lock. `lock` is the lock file the
 * run holds; `.pairloop/lock` under `root` when left out.
 */
type Active = { root: string; dir: string; status: Status; lock?: string };

/** Every run in progress in this process, by run id: an MCP server or a queue worker drives several at once. */
const active = new Map<string, Required<Active>>();

export function setActiveRun(a: Active): void {
  active.set(a.status.id, { ...a, lock: a.lock ?? join(a.root, DIR, "lock"), status: structuredClone(a.status) });
}

/** The status to save on a hard exit: the one from the start of the step in progress. */
export function updateActiveStatus(status: Status): void {
  const a = active.get(status.id);
  if (a) a.status = structuredClone(status);
}

/** Forgets one run; with no id, every run. */
export function clearActiveRun(id?: string): void {
  if (id === undefined) active.clear();
  else active.delete(id);
}

/**
 * Synchronously saves every active run as interrupted and removes each one's lock if this process holds it.
 * For the hard-exit path (second signal, closed terminal, process exit), where nothing async can run.
 */
export function abandonActiveRunSync(): void {
  const runs = [...active.values()];
  active.clear();
  for (const a of runs) {
    try {
      const s: Status = { ...a.status, state: "interrupted", updated_at: new Date().toISOString() };
      delete s.reason;
      const file = join(a.dir, "status.json");
      const tmp = `${file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(s, null, 2));
      renameSync(tmp, file);
    } catch {
      /* best effort: the process is going away */
    }
    try {
      const held = JSON.parse(readFileSync(a.lock, "utf8")) as { pid?: number };
      if (held.pid === process.pid) rmSync(a.lock, { force: true });
    } catch {
      /* no lock, or not ours */
    }
  }
}
