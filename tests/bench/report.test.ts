import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportDiffs, renderReport, summarize, wilson } from "../../src/bench/report.js";
import type { BenchResult } from "../../src/bench/runner.js";

const r = (o: Partial<BenchResult>): BenchResult => ({ config: "a", task: "t", repeat: 1, exitCode: 0, passed: true, rounds: 1, seconds: 10, listUsd: null, cashUsd: null, unpriced: [], helperCalls: 0, escalations: 0, runId: "x", ...o });

describe("bench report", () => {
  it("report: cost per success is total cost ÷ passes and — when unknown or zero passes", () => {
    const [a, b, c] = summarize([
      r({ config: "a", listUsd: 1, cashUsd: 0.5 }), r({ config: "a", repeat: 2, listUsd: 2, cashUsd: 0.5, passed: false }),
      r({ config: "b" }),
      r({ config: "c", listUsd: 3, passed: false }),
    ]);
    expect(a).toMatchObject({ runs: 2, passed: 1, passRate: 0.5, listUsd: 3, cashUsd: 1, listPerSuccess: 3, cashPerSuccess: 1 });
    expect(b).toMatchObject({ listUsd: null, listPerSuccess: null, cashPerSuccess: null });
    expect(c).toMatchObject({ passed: 0, listUsd: 3, listPerSuccess: null });
    const md = renderReport([a!, b!, c!], []);
    expect(md).toMatch(/\| b \| 1\/1 \| 100% \(21–100%\) \| — \| — \|/);
    expect(md).toMatch(/\| c \| 0\/1 \| 0% \(0–79%\) \| — \| — \|/);
    expect(md).toMatch(/\| c \| 1 \| 10 \| \$3\.00 \| — \| 0 \|/);
  });

  it("report: blocked runs are counted per arm and left out of the pass rate, medians, cost per success and pairs", () => {
    const blocked = (o: Partial<BenchResult>) => r({ passed: false, blocked: "spend cap reached: $50.10 of the $50.00 day cap; raise limits.day_usd to continue", error: "blocked: spend cap reached: $50.10 of the $50.00 day cap; raise limits.day_usd to continue", ...o });
    const rs = [
      r({ config: "a", task: "t1", rounds: 2, seconds: 10, cashUsd: 1 }),
      blocked({ config: "a", task: "t2", rounds: 9, seconds: 900, cashUsd: 3 }),
      r({ config: "b", task: "t1", cashUsd: 1 }),
      r({ config: "b", task: "t2", cashUsd: 1, passed: false }),
    ];
    const [a, b] = summarize(rs);
    expect(a).toMatchObject({ runs: 1, passed: 1, passRate: 1, blocked: 1, medianRounds: 2, medianSeconds: 10, cashUsd: 4, cashPerSuccess: 1 });
    expect(b).toMatchObject({ runs: 2, passed: 1, blocked: 0 });
    const md = renderReport([a!, b!], rs);
    expect(md).toContain("| Arm | Passed | Pass rate | List per success | Cash per success | Blocked |");
    expect(md).toMatch(/\| a \| 1\/1 \| 100% .* \| 1 \|/);
    expect(md).toContain("A blocked run was stopped by a spend cap or a usage limit before it finished.");
    expect(md).toContain("- a / t2 / 1: blocked: spend cap reached: $50.10 of the $50.00 day cap");
    // t2 has no result for a, so b's failure there is no win for a and no loss for b
    expect(md).toContain("- b passed 0 tasks a failed");
    expect(md).toContain("- a passed 0 tasks b failed");
    expect(md).toMatch(/\| t2 \| a \| 0\/0 \|/);
    // with nothing blocked there is no Blocked column
    expect(renderReport(summarize([rs[0]!]), [rs[0]!])).not.toContain("Blocked");
  });

  it("report: medians", () => {
    const [s] = summarize([
      r({ rounds: 1, seconds: 5 }), r({ rounds: 5, seconds: 100 }), r({ rounds: 2, seconds: 7 }), r({ rounds: 4, seconds: 9 }),
    ]);
    expect(s).toMatchObject({ medianRounds: 3, medianSeconds: 8 });
  });

  it("report: a per-task table follows the summary, and errors are listed", () => {
    const rs = [r({ task: "x" }), r({ task: "y", passed: false, error: "boom | bad" })];
    const md = renderReport(summarize(rs), rs);
    expect(md.indexOf("## By arm")).toBeLessThan(md.indexOf("## By task"));
    expect(md).toMatch(/\| x \| a \| 1\/1 \|/);
    expect(md).toMatch(/\| y \| a \| 0\/1 \|/);
    expect(md).toContain("a / y / 1: boom | bad");
  });

  it("report: helper calls are counted and the costs carry no helper note", () => {
    const rs = [r({ config: "h", listUsd: 2, helperCalls: 3 }), r({ config: "h", repeat: 2, listUsd: 1, helperCalls: 4, passed: false }), r({ config: "p", listUsd: 1 })];
    const [h, p] = summarize(rs);
    expect(h).toMatchObject({ helperCalls: 7, listUsd: 3 });
    expect(p).toMatchObject({ helperCalls: 0 });
    const md = renderReport([h!, p!], rs);
    expect(md).toContain("| Helper calls |");
    expect(md).not.toContain("excludes helper");
  });

  it("wilson gives the 95% interval", () => {
    const [lo, hi] = wilson(16, 20);
    expect(lo).toBeCloseTo(0.584, 2);
    expect(hi).toBeCloseTo(0.919, 2);
    const [l2, h2] = wilson(2, 2);
    expect(l2).toBeCloseTo(0.342, 2);
    expect(h2).toBeCloseTo(1, 5);
    expect(wilson(0, 0)).toEqual([0, 1]);
  });

  it("the report shows list and cash per success", () => {
    const rs = [r({ listUsd: 0.5, cashUsd: 0.1 }), r({ repeat: 2, listUsd: 0.5, cashUsd: 0.1 })];
    expect(renderReport(summarize(rs), rs)).toContain("| a | 2/2 | 100% (34–100%) | $0.50 | $0.10 |");
  });

  it("unpriced calls are named under the arm table", () => {
    const rs = [r({ unpriced: ["implementer (codex)"] })];
    expect(renderReport(summarize(rs), rs)).toContain("- a: implementer (codex)");
  });

  it("pairs list the tasks one arm passed and the other failed", () => {
    const rs = [
      r({ config: "a", task: "t1" }), r({ config: "b", task: "t1", passed: false }),
      r({ config: "a", task: "t2", passed: false }), r({ config: "b", task: "t2" }),
      r({ config: "a", task: "t3" }), r({ config: "b", task: "t3" }),
    ];
    const md = renderReport(summarize(rs), rs);
    expect(md).toContain("b passed 1 task a failed: t2");
    expect(md).toContain("a passed 1 task b failed: t1");
    expect(md.indexOf("## By arm")).toBeLessThan(md.indexOf("## Pairs"));
    expect(md.indexOf("## Pairs")).toBeLessThan(md.indexOf("## By task"));
  });

  it("a task counts as passed only when more than half its repeats passed, and a lone arm has no pairs", () => {
    const rs = [
      r({ config: "a", repeat: 1 }), r({ config: "a", repeat: 2, passed: false }),
      r({ config: "b", repeat: 1 }), r({ config: "b", repeat: 2 }),
    ];
    const md = renderReport(summarize(rs), rs);
    expect(md).toContain("b passed 1 task a failed: t");
    expect(md).toContain("a passed 0 tasks b failed\n");
    const one = [r({})];
    expect(renderReport(summarize(one), one)).not.toContain("## Pairs");
  });

  it("exportDiffs reports a passing run whose diff can't be read instead of dropping it silently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pl-diffs-"));
    await writeFile(join(dir, "ok"), "fine\n");
    const rs = [
      r({ config: "alpha", diffFile: join(dir, "ok") }),
      r({ config: "beta", repeat: 2, diffFile: join(dir, "gone") }),
      r({ config: "gamma", repeat: 3 }),
    ];
    const missing = await exportDiffs(rs, join(dir, "out"));
    expect(missing.map((m) => [m.task, m.arm, m.repeat])).toEqual([["t", "beta", 2], ["t", "gamma", 3]]);
    expect(missing[0]!.reason).toContain("gone");
    const key = JSON.parse(await readFile(join(dir, "out", "key.json"), "utf8"));
    expect(key.missing).toEqual(missing);
    expect(Object.keys(key.tasks)).toEqual(["t"]);
    expect(await readdir(join(dir, "out", "t"))).toEqual(["A.diff"]);
  });

  it("exportDiffs hides which arm wrote which diff", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pl-diffs-"));
    const src = join(dir, "src");
    await mkdir(src);
    await writeFile(join(src, "x"), "diff for first\n");
    await writeFile(join(src, "y"), "diff for second\n");
    await writeFile(join(src, "z"), "failing\n");
    const rs = [
      r({ config: "alpha", diffFile: join(src, "x") }), r({ config: "beta", diffFile: join(src, "y") }),
      r({ config: "gamma", passed: false, diffFile: join(src, "z") }),
    ];
    const out = join(dir, "out");
    await exportDiffs(rs, out);
    expect((await readdir(join(out, "t"))).sort()).toEqual(["A.diff", "B.diff"]);
    const key = JSON.parse(await readFile(join(out, "key.json"), "utf8")) as { tasks: Record<string, Record<string, string>> };
    expect(Object.values(key.tasks["t"]!).sort()).toEqual(["alpha", "beta"]);
    for (const [letter, arm] of Object.entries(key.tasks["t"]!)) {
      expect(await readFile(join(out, "t", `${letter}.diff`), "utf8")).toBe(arm === "alpha" ? "diff for first\n" : "diff for second\n");
    }
    // nothing but key.json names an arm
    const names = [...(await readdir(out, { recursive: true }))].filter((n) => n !== "key.json");
    for (const n of names) expect(n).not.toMatch(/alpha|beta|gamma/);
  });

  it("a task named missing can't collide with the missing list in key.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pl-diffs-"));
    await writeFile(join(dir, "ok"), "fine\n");
    const rs = [r({ task: "missing", config: "alpha", diffFile: join(dir, "ok") }), r({ task: "other", config: "beta", diffFile: join(dir, "gone") })];
    const missing = await exportDiffs(rs, join(dir, "out"));
    const key = JSON.parse(await readFile(join(dir, "out", "key.json"), "utf8"));
    expect(key.tasks.missing).toEqual({ A: "alpha" });
    expect(key.missing).toEqual(missing);
  });

  it("report: escalations are counted per arm, shown in a column, and the interval method is stated", () => {
    const rs = [r({ config: "e", escalations: 2 }), r({ config: "e", repeat: 2, escalations: 3 }), r({ config: "p" })];
    const [e, p] = summarize(rs);
    expect(e!.escalations).toBe(5);
    expect(p!.escalations).toBe(0);
    const md = renderReport([e!, p!], rs);
    expect(md).toContain("| Escalations |");
    expect(md).toContain("95% Wilson score interval");
  });

  it("report: a multi-line error stays on one list line", () => {
    const rs = [r({ passed: false, error: "git failed\nfatal: bad thing\n" })];
    expect(renderReport(summarize(rs), rs)).toContain("a / t / 1: git failed fatal: bad thing\n");
  });
});
