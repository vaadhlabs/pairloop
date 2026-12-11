import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { queueAddCommand, queueListCommand, queueRemoveCommand } from "../../src/commands/queue.js";
import { addQueued, claimQueued, listQueued, markRunning } from "../../src/queue/store.js";
import { workQueue } from "../../src/queue/worker.js";
import { readStatus } from "../../src/run/store.js";
import type { Workspace } from "../../src/workspace/file.js";
import type { Agent } from "../../src/agents/types.js";
import { makeWorkspace, runHint } from "../helpers/workspace.js";

const PLAN = `## Goal\nChange api.\n\n## Files\n- \`api/a.txt\`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- \`node -v\`\n\n## Difficulty\neasy\n`;
const ACCEPT = JSON.stringify({ verdict: "accept", summary: "ok", findings: [] });

let made: Awaited<ReturnType<typeof makeWorkspace>>;
let ws: Workspace;
beforeEach(async () => {
  made = await makeWorkspace();
  ws = made.ws;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await made.cleanup();
});

describe("workspace queue", () => {
  it("ws queue: add/list/work run workspace items in the state folder", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void out.push(m));

    expect(await queueAddCommand(ws.folder, "change the api file", { workspace: ws })).toBe(0);
    expect(await queueAddCommand(ws.folder, "drop this one later", { workspace: ws })).toBe(0);
    expect(out.join("\n")).toContain(`queue work --workspace ${ws.file}`);
    // the items live in the workspace's state folder, never in the workspace folder's own .pairloop/queue or a member
    expect((await readdir(join(ws.stateDir, "queue"))).filter((n) => n.endsWith(".json"))).toHaveLength(2);
    expect(existsSync(join(ws.folder, ".pairloop", "queue"))).toBe(false);
    for (const m of ws.members) expect(existsSync(join(m.repo, ".pairloop"))).toBe(false);

    out.length = 0;
    expect(await queueListCommand(ws.folder, ws)).toBe(0);
    expect(out.join("\n")).toMatch(/waiting {2}change the api file/);
    const [first, second] = await listQueued(ws);
    expect(await queueRemoveCommand(ws.folder, second!.id, ws)).toBe(0);
    expect((await listQueued(ws)).map((i) => i.id)).toEqual([first!.id]);

    const logs: string[] = [];
    const code = await workQueue(ws.folder, {
      workspace: ws,
      log: (m) => void logs.push(m),
      agents: { planner: new FakeAgent([{ output: PLAN }]), implementer: new FakeAgent([{ write: { "api/a.txt": "a\n" } }]), reviewer: new FakeAgent([{ output: ACCEPT }]), escalation: null },
    });
    expect(code, logs.join("\n")).toBe(0);
    expect(await listQueued(ws)).toEqual([]);
    const runs = await readdir(join(ws.stateDir, "runs"));
    expect(runs).toHaveLength(1);
    const status = await readStatus(join(ws.stateDir, "runs", runs[0]!));
    expect(status.state).toBe("accepted");
    expect(status.workspace).toBe(ws.file);
    expect(status.members?.map((m) => m.name)).toEqual(["api", "web"]);
    expect(await readFile(join(ws.stateDir, "runs", runs[0]!, "result-api.patch"), "utf8")).toContain("a.txt");
    expect(logs.join("\n")).toMatch(/Queue done: 1 run, 1 accepted\./);
    // the run's end line takes the result as printed, from a folder outside the workspace
    const end = logs.find((l) => l.includes(" accepted; "))!;
    expect(end).toContain(`pairloop apply ${runs[0]} --workspace ${ws.file} takes the result`);
    const applied = await runHint(end);
    expect(applied.exitCode, applied.stderr).toBe(0);
    expect(await readFile(join(ws.folder, "api", "a.txt"), "utf8")).toBe("a\n");
    // the worker let go of its lock and the run's
    expect(existsSync(join(ws.stateDir, "queue", "worker.lock"))).toBe(false);
    expect((await readdir(join(ws.stateDir, "locks")).catch(() => [] as string[])).filter((n) => !n.includes("."))).toEqual([]);
    expect(existsSync(join(ws.folder, ".pairloop", "runs"))).toBe(false);
  });

  it("ws queue: a workspace path with a space is quoted in the hint", async () => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    const spaced = { ...ws, file: join(ws.folder, "my shop.code-workspace") };
    expect(await queueAddCommand(ws.folder, "change the api file", { workspace: spaced })).toBe(0);
    expect(out.join("\n")).toContain(`queue work --workspace ${JSON.stringify(spaced.file)} starts it`);
  });

  it("ws queue: a second worker for the same workspace is refused, naming the workspace", async () => {
    const { takeLock } = await import("../../src/run/store.js");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(ws.stateDir, "queue"), { recursive: true });
    const release = await takeLock(join(ws.stateDir, "queue", "worker.lock"), "queue-worker");
    try {
      await expect(workQueue(ws.folder, { workspace: ws })).rejects.toThrow(/another queue worker is already running in this workspace/);
    } finally {
      await release();
    }
  });

  it("ws queue: the interrupted line and the recovery line resume the run in the workspace, as printed", async () => {
    await addQueued(ws, "change the api file");
    const ac = new AbortController();
    const planning: Agent = { name: "fake", run: (t) => (ac.abort(), new FakeAgent([{ output: PLAN, delayMs: 60_000 }]).run(t)) };
    const logs: string[] = [];
    const code = await workQueue(ws.folder, { workspace: ws, signal: ac.signal, log: (m) => void logs.push(m), agents: { planner: planning, implementer: null, reviewer: null, escalation: null } });
    expect(code).toBe(1);
    const [id] = await readdir(join(ws.stateDir, "runs"));
    expect(logs.find((l) => l.includes(" interrupted; "))).toContain(`pairloop resume ${id} --workspace ${ws.file} continues it`);

    // a worker that died with that run going: the next worker's recovery line says the same
    await addQueued(ws, "the item the dead worker held");
    const [item] = await listQueued(ws);
    await claimQueued(ws, item!);
    await markRunning(ws, item!, id!);
    logs.length = 0;
    expect(await workQueue(ws.folder, { workspace: ws, log: (m) => void logs.push(m) })).toBe(0);
    const recovered = logs.find((l) => l.includes("stopped with its worker"))!;
    expect(recovered).toContain(`pairloop resume ${id} --workspace ${ws.file} continues it`);

    const script = join(ws.folder, "script.json");
    await writeFile(script, JSON.stringify({ planner: [{ output: PLAN }], implementer: [{ write: { "api/a.txt": "a\n" } }], reviewer: [{ output: ACCEPT }] }));
    const resumed = await runHint(recovered, { PAIRLOOP_FAKE_SCRIPT: script });
    expect(resumed.exitCode, resumed.stderr).toBe(0);
    expect(resumed.stdout).toContain(`Run ${id} accepted`);
  });
});
