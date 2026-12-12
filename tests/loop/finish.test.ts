import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { nextLines, summaryLines, worktreeLines } from "../../src/loop/finish.js";
import type { Status } from "../../src/run/store.js";

let dir: string;
afterEach(() => rm(dir, { recursive: true, force: true }));

const entry = (role: string, step: string, start: number, end: number) =>
  JSON.stringify({
    role, agent: "x", step, exit: 0,
    started: new Date(Date.UTC(2026, 0, 1, 0, 0, start)).toISOString(),
    ended: new Date(Date.UTC(2026, 0, 1, 0, 0, end)).toISOString(),
  });

describe("finish", () => {
  it("finish: helper entries overlapping a build entry don't add to build time", async () => {
    dir = await mkdtemp(join(tmpdir(), "pairloop-finish-"));
    await writeFile(
      join(dir, "log.jsonl"),
      [entry("implementer", "build", 0, 100), entry("helper", "build", 10, 30), entry("helper", "build", 40, 50)].join("\n") + "\n",
    );
    const lines = await summaryLines(dir, { id: "r1", state: "accepted", verdicts: [] } as unknown as Status, null);
    expect(lines.find((l) => l.startsWith("Time:"))).toBe("Time: build 1m40s");
    expect(lines).toContain("Helper calls: 2, 30.0s");
  });

  it("finish: the summary ends with the cost line", async () => {
    dir = await mkdtemp(join(tmpdir(), "pairloop-finish-"));
    const call = (role: string, agent: string, extra: object) => JSON.stringify({ role, agent, step: "build", exit: 0, started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:00:10.000Z", ...extra });
    await writeFile(
      join(dir, "log.jsonl"),
      [
        call("planner", "claude-code", { cost_usd: 0.6, cash_usd: 0, priced: "tool" }),
        call("reviewer", "claude-code", { cost_usd: 0.63, cash_usd: 0.4, priced: "table" }),
        call("implementer", "cursor-agent", { cost_usd: null, cash_usd: null, priced: "unpriced" }),
      ].join("\n") + "\n",
    );
    const lines = await summaryLines(dir, { id: "r1", state: "accepted", verdicts: [] } as unknown as Status, null);
    expect(lines.at(-1)).toBe("Cost: $1.23 list price, $0.40 cash (planner $0.60, reviewer $0.63); not priced: implementer (cursor-agent)");
    expect(lines.join("\n")).not.toContain("Known cost");
  });

  it("finish: the next step for each way a run ends", () => {
    const st = (o: Partial<Status>) => ({ id: "r1", state: "accepted", verdicts: [], ...o }) as unknown as Status;
    expect(nextLines(st({}))).toEqual(["Review the changes with git status and git diff, then commit when you're happy."]);
    expect(nextLines(st({ worktree: "/p/.pairloop/worktrees/r1" }))).toEqual(["Take the changes: pairloop apply r1 · drop them: pairloop discard r1"]);
    expect(nextLines(st({ worktree: "/w/.pairloop/ws-w/worktrees/r1", workspace: "/w/my w.code-workspace", members: [] }))).toEqual([
      'Take the changes: pairloop apply r1 --workspace "/w/my w.code-workspace" · drop them: pairloop discard r1 --workspace "/w/my w.code-workspace"',
    ]);
    expect(nextLines(st({ state: "stopped", reason: "the reviewer asks for a human: which API version?" }))).toEqual([
      "Needs your decision: the reviewer asks for a human: which API version? Then pairloop resume r1 carries on, or pairloop restore r1 start undoes the run's changes.",
    ]);
    expect(nextLines(st({ state: "stopped", reason: "stuck: no change; no escalation agent is configured", worktree: "/p/wt" }))).toEqual([
      "Needs your decision: stuck: no change; no escalation agent is configured. Then pairloop resume r1 carries on, pairloop restore r1 <round> goes back to a round, or pairloop discard r1 drops it.",
    ]);
    // an error or an interrupt: how to resume, in place or in a worktree
    expect(nextLines(st({ state: "error", reason: "x", step: "build" }))).toEqual(["Fix the cause, then pairloop resume r1 runs build again."]);
    expect(nextLines(st({ state: "interrupted", step: "tests", worktree: "/p/wt" }))).toEqual(["Interrupted during tests; pairloop resume r1 continues from there."]);
  });

  it("finish: a worktree run's lines say where it is; the take-or-drop line is left to nextLines when it has one", () => {
    const st = (state: string) => ({ id: "r1", state, step: "build", verdicts: [], worktree: "/p/wt" }) as unknown as Status;
    expect(worktreeLines(st("accepted"), "/p/r.patch")).toEqual(["Worktree: /p/wt", "Patch: /p/r.patch"]);
    expect(worktreeLines(st("stopped"), "/p/r.patch")).toEqual(["Worktree: /p/wt", "Patch: /p/r.patch"]);
    // an error or an interrupt ends on its resume line, so no take-or-drop line competes with it
    expect(worktreeLines(st("error"), null)).toEqual(["Worktree: /p/wt", "Patch: not written (see above)"]);
    expect(worktreeLines(st("interrupted"), "/p/r.patch")).toEqual(["Worktree: /p/wt", "Patch: /p/r.patch"]);
    // a run that ended some other way (it threw before saving an outcome) still says how to take or drop it
    expect(worktreeLines(st("running"), "/p/r.patch")).toEqual(["Worktree: /p/wt", "Patch: /p/r.patch", "pairloop apply r1 puts it in your working tree; pairloop discard r1 drops it."]);
  });
});
