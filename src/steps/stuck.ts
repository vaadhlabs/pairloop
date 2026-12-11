import type { Review } from "./review.js";
import type { TestResult } from "./tests.js";

type Round = { diff: string; tests: TestResult; review: Review };

/** Signs that a round went nowhere: no change, the same must-fix again, fewer passing tests. */
export function stuckSignals(prev: Round | null, cur: Round): string[] {
  if (!prev) return [];
  const out: string[] = [];
  if (prev.diff === cur.diff) out.push("no change");

  const must = (r: Review) => r.findings.filter((f) => f.severity === "must_fix");
  const titles = new Set(must(prev.review).map((f) => f.title.trim().toLowerCase()));
  // an empty location says nothing, so two findings without one are not the same place
  const wheres = new Set(must(prev.review).map((f) => f.where.trim()).filter(Boolean));
  for (const f of must(cur.review)) {
    const where = f.where.trim();
    if (titles.has(f.title.trim().toLowerCase()) || (where && wheres.has(where))) out.push(`repeated: ${f.id}`);
  }

  const a = prev.tests.passed;
  const b = cur.tests.passed;
  if (a !== null && b !== null && b < a) out.push("tests worse");
  return out;
}
