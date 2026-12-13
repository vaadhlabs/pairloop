import type { Review } from "./review.js";
import { failingNames, MAX_FAILING_NAMES, type TestResult } from "./tests.js";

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
  else if (sameFailures(prev.tests, cur.tests)) out.push(SAME_TESTS_FAILING);
  return out;
}

/** The signal for the same tests failing again; with no escalation agent it is only said, see the orchestrator. */
export const SAME_TESTS_FAILING = "same tests failing";

/**
 * The same tests fail in both rounds: as many failed, and the same names in any order. A list cut at the cap may have
 * left different names out, so a capped list (in any member) never counts.
 */
function sameFailures(a: TestResult, b: TestResult): boolean {
  if (a.failed === null || a.failed !== b.failed) return false;
  if (capped(a) || capped(b)) return false;
  return sameSet(failingNames(a), failingNames(b));
}

const capped = (t: TestResult): boolean => (t.members ? t.members.some((m) => (m.failing?.length ?? 0) >= MAX_FAILING_NAMES) : (t.failing?.length ?? 0) >= MAX_FAILING_NAMES);

/** Both non-empty and holding the same names, in any order. */
function sameSet(a: string[], b: string[]): boolean {
  if (!a.length || !b.length) return false;
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((n) => y.has(n));
}
