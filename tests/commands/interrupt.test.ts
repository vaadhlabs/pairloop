import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hardStop, withInterrupt } from "../../src/commands/common.js";
import { runProcess } from "../../src/agents/process.js";
import { runShell } from "../../src/steps/tests.js";
import { liveGroups } from "../../src/agents/groups.js";
import { clearActiveRun, setActiveRun } from "../../src/run/active.js";
import type { Status } from "../../src/run/store.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  clearActiveRun();
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}
async function until(cond: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return cond();
}

describe.skipIf(process.platform === "win32")("interrupt", () => {
  it("interrupt: runProcess and runShell register their groups while they run", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pairloop-int-"));
    dirs.push(cwd);
    const p = runProcess(["node", "-e", "setTimeout(()=>{},300)"], { cwd, timeoutMs: 10_000 });
    const s = runShell(`node -e "setTimeout(()=>{},300)"`, { cwd, timeoutMs: 10_000 });
    expect(await until(() => liveGroups().length === 2)).toBe(true);
    await Promise.all([p, s]);
    expect(liveGroups()).toEqual([]);
  });

  it("interrupt: a second SIGHUP kills every group, saves interrupted, releases the lock and exits", async () => {
    const root = await mkdtemp(join(tmpdir(), "pairloop-int-"));
    dirs.push(root);
    const dir = join(root, ".pairloop", "runs", "r1");
    await mkdir(dir, { recursive: true });
    await writeFile(join(root, ".pairloop", "lock"), JSON.stringify({ pid: process.pid, runId: "r1" }));
    const status = { id: "r1", state: "running", step: "build", round: 0 } as Status;
    setActiveRun({ root, dir, status });

    const exits: Array<number | undefined> = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exits.push(code);
      return undefined as never;
    }) as typeof process.exit);
    vi.spyOn(console, "error").mockImplementation(() => {});

    let pid = 0;
    const p = withInterrupt(async () => {
      // an agent that ignores SIGTERM, so only the hard kill can stop it
      const r = runProcess(["node", "-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { cwd: root, timeoutMs: 60_000 });
      await until(() => liveGroups().length === 1);
      pid = liveGroups()[0]!;
      process.emit("SIGHUP", "SIGHUP");
      process.emit("SIGHUP", "SIGHUP");
      return r;
    });
    await p;
    expect(exits).toEqual([130]);
    expect(await until(() => !alive(pid), 3000)).toBe(true);
    const saved = JSON.parse(await readFile(join(dir, "status.json"), "utf8"));
    expect(saved).toMatchObject({ id: "r1", state: "interrupted", step: "build" });
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("interrupt: a hard stop saves every active run in the process and frees each run's own lock", async () => {
    const root = await mkdtemp(join(tmpdir(), "pairloop-int-"));
    dirs.push(root);
    await mkdir(join(root, ".pairloop", "locks"), { recursive: true });
    for (const id of ["w1", "w2"]) {
      await mkdir(join(root, ".pairloop", "runs", id), { recursive: true });
      const lock = join(root, ".pairloop", "locks", id);
      await writeFile(lock, JSON.stringify({ pid: process.pid, runId: id }));
      setActiveRun({ root, dir: join(root, ".pairloop", "runs", id), lock, status: { id, state: "running", step: "test", round: 1 } as Status });
    }
    // a lock held by someone else is left alone
    await writeFile(join(root, ".pairloop", "lock"), JSON.stringify({ pid: process.pid + 1, runId: "other" }));
    hardStop();
    for (const id of ["w1", "w2"]) {
      const saved = JSON.parse(await readFile(join(root, ".pairloop", "runs", id, "status.json"), "utf8"));
      expect(saved).toMatchObject({ id, state: "interrupted", step: "test" });
      expect(existsSync(join(root, ".pairloop", "locks", id))).toBe(false);
    }
    expect(existsSync(join(root, ".pairloop", "lock"))).toBe(true);
  });
});
