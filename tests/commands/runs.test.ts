import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runsText } from "../../src/commands/runs.js";

let state: string;
afterEach(() => rm(state, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-11T12:00:00Z");

async function run(id: string, o: { state?: string; minutesAgo: number; prompt: string; worktree?: boolean; cost?: object; log?: string[] }) {
  const dir = join(state, "runs", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "prompt.md"), o.prompt);
  const started = new Date(NOW - o.minutesAgo * 60_000).toISOString();
  await writeFile(
    join(dir, "status.json"),
    JSON.stringify({ id, prompt: o.prompt, state: o.state ?? "accepted", step: "done", started_at: started, updated_at: started, ...(o.worktree ? { worktree: `/p/wt/${id}` } : {}), ...(o.cost ? { cost: o.cost } : {}) }),
  );
  if (o.log) await writeFile(join(dir, "log.jsonl"), o.log.join("\n") + "\n");
}

describe("runs", () => {
  it("runs: newest first, with state, age, where it worked and the prompt's first line, within 100 columns", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    await run("20261211-090000-aaaa", { minutesAgo: 180, prompt: "add a health check endpoint\nwith details", state: "stopped" });
    await run("20261211-115930-bbbb", { minutesAgo: 0.5, prompt: "x".repeat(200), worktree: true, state: "running" });
    await run("20261209-120000-cccc", { minutesAgo: 2 * 24 * 60, prompt: "fix the login form", state: "applied", worktree: true });
    // a folder a run is still being made in has no status yet; it is left out
    await mkdir(join(state, "runs", "20261211-115959-dddd"), { recursive: true });
    const lines = await runsText(state, { now: NOW });
    expect(lines).toEqual([
      `20261211-115930-bbbb  running      30s ago  worktree        -  ${"x".repeat(36)}…`,
      "20261211-090000-aaaa  stopped       3h ago  in place        -  add a health check endpoint",
      "20261209-120000-cccc  applied       2d ago  worktree        -  fix the login form",
    ]);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(100);
  });

  it("runs: the last 20, with a line saying how to see the rest; --all shows every run", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    for (let i = 0; i < 23; i++) await run(`20261211-1100${String(i).padStart(2, "0")}-aaaa`, { minutesAgo: 60 - i, prompt: `task ${i}` });
    const lines = await runsText(state, { now: NOW });
    expect(lines).toHaveLength(21);
    expect(lines[0]).toContain("task 22");
    expect(lines[19]).toContain("task 3");
    expect(lines[20]).toBe("3 older runs: pairloop runs --all");
    expect(await runsText(state, { now: NOW, all: true })).toHaveLength(23);
  });

  it("runs: a status.json that is corrupt or lacks a string id or state is listed as unreadable, in its place by the folder's time", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    // run ids carry the local time they were made, as newRunId writes them
    const idAt = (minutesAgo: number, tail: string) => {
      const d = new Date(NOW - minutesAgo * 60_000);
      const p = (n: number) => String(n).padStart(2, "0");
      return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${tail}`;
    };
    const good = idAt(60, "aaaa");
    await run(good, { minutesAgo: 60, prompt: "good one" });
    const bad = async (id: string, text: string) => {
      await mkdir(join(state, "runs", id), { recursive: true });
      await writeFile(join(state, "runs", id, "status.json"), text);
      return id;
    };
    const corrupt = await bad(idAt(30, "bbbb"), "{ not json");
    const noId = await bad(idAt(90, "cccc"), JSON.stringify({ state: "accepted", started_at: new Date(NOW - 90 * 60_000).toISOString() }));
    const wrongTypes = await bad(idAt(120, "dddd"), JSON.stringify({ id: 7, state: ["x"], prompt: 3 }));
    expect(await runsText(state, { now: NOW })).toEqual([
      `${corrupt}  unreadable status.json`,
      `${good}  accepted      1h ago  in place        -  good one`,
      `${noId}  unreadable status.json`,
      `${wrongTypes}  unreadable status.json`,
    ]);
  });

  it("runs: a cost column from status.cost, falling back to the log for a run that has none", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    const cost = { listUsd: 1.5, cashUsd: 0.5, byRole: { planner: 1.5 }, unpriced: [], calls: 1 };
    await run("20261211-110000-aaaa", { minutesAgo: 60, prompt: "recorded", cost });
    const old = JSON.stringify({ role: "reviewer", agent: "claude-code", step: "review", started: "t", ended: "t", exit: 0, cost_usd: 0.7 });
    await run("20261211-111000-bbbb", { minutesAgo: 50, prompt: "old log", log: [old, "{torn"] });
    expect(await runsText(state, { now: NOW })).toEqual([
      "20261211-111000-bbbb  accepted     50m ago  in place    $0.70  old log",
      "20261211-110000-aaaa  accepted      1h ago  in place    $1.50  recorded",
    ]);
  });

  it("runs: an interrupted or running run reads its log, not the cost an earlier stop saved; a final state trusts the saved cost", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    const stale = { listUsd: 1, cashUsd: 0, byRole: { planner: 1 }, unpriced: [], calls: 1 };
    const call = (c: number) => JSON.stringify({ role: "reviewer", agent: "x", step: "review", started: "t", ended: "t", exit: 0, cost_usd: c });
    await run("20261211-110000-aaaa", { minutesAgo: 60, prompt: "cut off", state: "interrupted", cost: stale, log: [call(1), call(2)] });
    await run("20261211-111000-bbbb", { minutesAgo: 50, prompt: "done", state: "stopped", cost: stale, log: [call(1), call(2)] });
    expect(await runsText(state, { now: NOW })).toEqual([
      "20261211-111000-bbbb  stopped      50m ago  in place    $1.00  done",
      "20261211-110000-aaaa  interrupted   1h ago  in place    $3.00  cut off",
    ]);
  });

  it("runs: a run under a cent shows four decimals, not $0.00", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    await run("20261211-110000-aaaa", { minutesAgo: 60, prompt: "cheap", cost: { listUsd: 0.0042, cashUsd: 0, byRole: {}, unpriced: [], calls: 1 } });
    expect(await runsText(state, { now: NOW })).toEqual(["20261211-110000-aaaa  accepted      1h ago  in place  $0.0042  cheap"]);
  });

  it("runs: none yet", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    expect(await runsText(state, { now: NOW })).toEqual([`no runs yet; start one with pairloop "<what to build>"`]);
  });
});
