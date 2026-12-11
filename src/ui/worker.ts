import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import type { Workspace } from "../workspace/file.js";
import { cliEntry } from "../helper/wire.js";
import { queueDir, type QueuePlace } from "../queue/store.js";

/** Starts `pairloop queue work` for the project, or with `--workspace <file>` for a workspace, and returns its pid (undefined when it didn't start). */
export type WorkerSpawner = (root: string, workspace?: Pick<Workspace, "file" | "stateDir">) => number | undefined;

export const workerLockPath = (place: QueuePlace) => join(queueDir(place), "worker.lock");
export const workerLogPath = (place: QueuePlace) => join(queueDir(place), "worker.log");

/**
 * The same pairloop that serves the page, run detached in the project root; its output is written to
 * `.pairloop/queue/worker.log` (started fresh each time). No shell is involved: node and the CLI file are given as an argument list.
 */
export const spawnWorker: WorkerSpawner = (root, workspace) => {
  const place: QueuePlace = workspace ?? root;
  mkdirSync(queueDir(place), { recursive: true });
  const log = openSync(workerLogPath(place), "w");
  try {
    const args = [cliEntry(), ...(workspace ? ["--workspace", workspace.file] : []), "queue", "work"];
    const child = spawn(process.execPath, args, { cwd: root, detached: true, stdio: ["ignore", log, log] });
    // a failed start (no such file) is a worker that never took its lock; the page shows it as not working
    child.on("error", () => {});
    child.unref();
    return child.pid;
  } finally {
    closeSync(log);
  }
};

/** True while the process is alive. */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
