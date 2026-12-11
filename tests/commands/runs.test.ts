import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runsText } from "../../src/commands/runs.js";

let state: string;
afterEach(() => rm(state, { recursive: true, force: true }));

const NOW = Date.parse("2026-12-11T12:00:00Z");

async function run(id: string, o: { state?: string; minutesAgo: number; prompt: string; worktree?: boolean }) {
  const dir = join(state, "runs", id);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "prompt.md"), o.prompt);
  const started = new Date(NOW - o.minutesAgo * 60_000).toISOString();
  await writeFile(
    join(dir, "status.json"),
    JSON.stringify({ id, prompt: o.prompt, state: o.state ?? "accepted", step: "done", started_at: started, updated_at: started, ...(o.worktree ? { worktree: `/p/wt/${id}` } : {}) }),
  );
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
      `20261211-115930-bbbb  running      30s ago  worktree  ${"x".repeat(45)}…`,
      "20261211-090000-aaaa  stopped       3h ago  in place  add a health check endpoint",
      "20261209-120000-cccc  applied       2d ago  worktree  fix the login form",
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

  it("runs: none yet", async () => {
    state = await mkdtemp(join(tmpdir(), "pairloop-runs-"));
    expect(await runsText(state, { now: NOW })).toEqual([`no runs yet; start one with pairloop "<what to build>"`]);
  });
});
