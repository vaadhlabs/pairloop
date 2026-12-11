import { spawnSync } from "node:child_process";

/**
 * Process groups (POSIX) or process trees (Windows) that pairloop started and that may still be running:
 * every agent and every shell command. A hard exit kills them all, so nothing keeps editing the project
 * after pairloop is gone.
 */
const live = new Set<number>();

export const isWin = process.platform === "win32";

export function trackGroup(pid: number): void {
  live.add(pid);
}

export function untrackGroup(pid: number): void {
  live.delete(pid);
}

export function liveGroups(): number[] {
  return [...live];
}

/** Send a signal to the whole group. False when the group is already gone. */
export function signalGroup(pid: number, sig: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false;
  }
}

/** SIGKILL the group (POSIX) or the tree (Windows), synchronously. Safe on a dead group. */
export function killGroupNow(pid: number): void {
  if (isWin) spawnSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
  else signalGroup(pid, "SIGKILL");
}

/** Kill every registered group at once. Synchronous, so it is safe in an 'exit' handler. */
export function killAllGroups(): void {
  for (const pid of live) killGroupNow(pid);
  live.clear();
}
