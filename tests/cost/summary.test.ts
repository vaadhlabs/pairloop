import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { costLine, readRunLog, runCost, summarizeCost } from "../../src/cost/summary.js";
import type { LogEntry } from "../../src/run/store.js";

const t0 = "2026-01-01T00:00:00.000Z";
const t1 = "2026-01-01T00:00:10.000Z";
const entry = (o: Partial<LogEntry>): LogEntry => ({ role: "reviewer", agent: "claude-code", step: "review", started: t0, ended: t1, exit: 0, ...o });

describe("cost summary", () => {
  it("costLine shows list, cash and roles", () => {
    expect(costLine({ listUsd: 1.23, cashUsd: 0.4, byRole: { planner: 0.6, reviewer: 0.63 }, unpriced: [], calls: 3 })).toBe(
      "Cost: $1.23 list price, $0.40 cash (planner $0.60, reviewer $0.63)",
    );
  });

  it("unpriced calls are named, never folded into zero", () => {
    const c = summarizeCost([entry({ role: "implementer", agent: "cursor-agent", priced: "unpriced", cost_usd: null })]);
    expect(costLine(c)).toBe("Cost: not reported (not priced: implementer (cursor-agent))");
  });

  it("an old log line with only cost_usd still counts", () => {
    const c = summarizeCost([{ role: "reviewer", agent: "claude-code", step: "review", started: t0, ended: t1, exit: 0, cost_usd: 0.7 }]);
    expect(c.listUsd).toBe(0.7);
    expect(c.cashUsd).toBeNull();
    expect(costLine(c)).toBe("Cost: $0.70 list price (reviewer $0.70)");
  });

  it("an unpriced call is named by its model when the log has one", () => {
    const c = summarizeCost([entry({ role: "reviewer", agent: "endpoint", model: "mystery-1", priced: "unpriced", cost_usd: null })]);
    expect(c.unpriced).toEqual(["reviewer (mystery-1)"]);
  });

  it("sums per role and cash, counts the helper, names each unpriced call once", () => {
    const c = summarizeCost([
      entry({ role: "planner", cost_usd: 0.5, cash_usd: 0, priced: "tool" }),
      entry({ role: "reviewer", cost_usd: 0.25, cash_usd: 0.25, priced: "table" }),
      entry({ role: "reviewer", cost_usd: 0.25, cash_usd: 0.25, priced: "table" }),
      entry({ role: "helper", cost_usd: 0.1, cash_usd: 0.1, priced: "table" }),
      entry({ role: "implementer", agent: "cursor-agent", priced: "unpriced", cost_usd: null }),
      entry({ role: "implementer", agent: "cursor-agent", priced: "unpriced", cost_usd: null }),
      entry({ role: "build-log", cost_usd: 99 }),
    ]);
    expect(c).toEqual({ listUsd: 1.1, cashUsd: 0.6, byRole: { planner: 0.5, reviewer: 0.5, helper: 0.1 }, unpriced: ["implementer (cursor-agent)"], calls: 6 });
    expect(costLine(c)).toBe("Cost: $1.10 list price, $0.60 cash (planner $0.50, reviewer $0.50, helper $0.10); not priced: implementer (cursor-agent)");
  });

  it("small amounts keep four decimals", () => {
    expect(costLine({ listUsd: 0.0042, cashUsd: 0, byRole: { planner: 0.0042 }, unpriced: [], calls: 1 })).toBe("Cost: $0.0042 list price, $0.00 cash (planner $0.0042)");
  });

  it("readRunLog skips a torn line; runCost prefers what the run recorded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-cost-"));
    try {
      await writeFile(join(dir, "log.jsonl"), `${JSON.stringify(entry({ cost_usd: 0.3 }))}\n{torn\n`);
      expect(await readRunLog(dir)).toHaveLength(1);
      expect((await runCost(dir)).listUsd).toBe(0.3);
      const rec = { listUsd: 9, cashUsd: null, byRole: {}, unpriced: [], calls: 1 };
      expect(await runCost(dir, rec)).toBe(rec);
      expect(await readRunLog(join(dir, "none"))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
