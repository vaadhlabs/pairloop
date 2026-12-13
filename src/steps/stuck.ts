import type { Review } from "./review.js";
import { failingNames, type TestResult } from "./tests.js";

type Round = { diff: string; tests: TestResult; review: Review };

/** Signs that a round went nowhere: no change, the same must-fix again, fewer passing tests, or the same tests still failing. */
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
  else if (sameSet(failingNames(prev.tests), failingNames(cur.tests))) out.push("same tests failing");
  return out;
}

/** Both non-empty and holding the same names, in any order. */
function sameSet(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((n) => y.has(n));
}
