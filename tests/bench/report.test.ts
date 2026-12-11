import { describe, expect, it } from "vitest";
import { renderReport, summarize } from "../../src/bench/report.js";
import type { BenchResult } from "../../src/bench/runner.js";

const r = (o: Partial<BenchResult>): BenchResult => ({ config: "a", task: "t", repeat: 1, exitCode: 0, passed: true, rounds: 1, seconds: 10, costUsd: null, helperCalls: 0, runId: "x", ...o });

describe("bench report", () => {
  it("report: cost per success is total cost ÷ passes and — when unknown or zero passes", () => {
    const [a, b, c] = summarize([
      r({ config: "a", costUsd: 1 }), r({ config: "a", repeat: 2, costUsd: 2, passed: false }),
      r({ config: "b" }),
      r({ config: "c", costUsd: 3, passed: false }),
    ]);
    expect(a).toMatchObject({ runs: 2, passed: 1, passRate: 0.5, costUsd: 3, costPerSuccess: 3 });
    expect(b).toMatchObject({ costUsd: null, costPerSuccess: null });
    expect(c).toMatchObject({ passed: 0, costUsd: 3, costPerSuccess: null });
    const md = renderReport([a!, b!, c!], []);
    expect(md).toMatch(/\| b \| 1\/1 \| 100% \| 1 \| 10 \| — \| — \|/);
    expect(md).toMatch(/\| c \| 0\/1 \| 0% \| 1 \| 10 \| \$3\.00 \| — \|/);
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
    expect(md.indexOf("## By config")).toBeLessThan(md.indexOf("## By task"));
    expect(md).toMatch(/\| x \| a \| 1\/1 \|/);
    expect(md).toMatch(/\| y \| a \| 0\/1 \|/);
    expect(md).toContain("a / y / 1: boom | bad");
  });

  it("report: helper calls get a column, and a cost that leaves them out says so", () => {
    const rs = [r({ config: "h", costUsd: 2, helperCalls: 3 }), r({ config: "h", repeat: 2, costUsd: 1, helperCalls: 4, passed: false }), r({ config: "p", costUsd: 1 })];
    const [h, p] = summarize(rs);
    expect(h).toMatchObject({ helperCalls: 7, costUsd: 3 });
    expect(p).toMatchObject({ helperCalls: 0 });
    const md = renderReport([h!, p!], rs);
    expect(md).toContain("| Helper calls |");
    expect(md).toContain("| h | 1/2 | 50% | 1 | 10 | $3.00 (excludes helper) | $3.00 (excludes helper) | 7 |");
    expect(md).toMatch(/\| p \| 1\/1 \| 100% \| 1 \| 10 \| \$1\.00 \| \$1\.00 \| 0 \|/);
    expect(md).toMatch(/\| t \| h \| 1\/2 \| 1 \| 10 \| \$3\.00 \(excludes helper\) \|/);
  });

  it("report: a multi-line error stays on one list line", () => {
    const rs = [r({ passed: false, error: "git failed\nfatal: bad thing\n" })];
    expect(renderReport(summarize(rs), rs)).toContain("a / t / 1: git failed fatal: bad thing\n");
  });
});
