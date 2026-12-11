import { describe, expect, it } from "vitest";
import type { Finding, Review } from "../../src/steps/review.js";
import { stuckSignals } from "../../src/steps/stuck.js";
import type { TestResult } from "../../src/steps/tests.js";

const f = (id: string, title: string, where = "a.ts:1", severity: Finding["severity"] = "must_fix"): Finding => ({ id, severity, title, where, problem: "p", why: "w", fix: "x" });
const rev = (...findings: Finding[]): Review => ({ verdict: "fix", summary: "", prompt_issues: [], plan_issues: [], findings, previous: [] });
const tests = (passed: number | null): TestResult => ({ ran: true, exitCode: 0, passed, failed: 0, timedOut: false, outputTail: "" });
const round = (diff: string, passed: number | null, review: Review) => ({ diff, tests: tests(passed), review });

describe("stuck", () => {
  it("stuck: identical diff", () => {
    expect(stuckSignals(round("d", 5, rev()), round("d", 5, rev()))).toEqual(["no change"]);
  });

  it("stuck: repeated title", () => {
    const prev = round("a", 5, rev(f("R1.1", "Null deref", "x.ts:1")));
    expect(stuckSignals(prev, round("b", 5, rev(f("R2.1", "  null DEREF ", "y.ts:9"))))).toEqual(["repeated: R2.1"]);
    expect(stuckSignals(prev, round("b", 5, rev(f("R2.1", "Other", " x.ts:1 "))))).toEqual(["repeated: R2.1"]);
  });

  it("stuck: only must-fix findings are compared", () => {
    const prev = round("a", 5, rev(f("R1.1", "Same", "x.ts:1", "should_fix")));
    expect(stuckSignals(prev, round("b", 5, rev(f("R2.1", "Same", "x.ts:1"))))).toEqual([]);
  });

  it("stuck: tests worse", () => {
    expect(stuckSignals(round("a", 5, rev()), round("b", 4, rev()))).toEqual(["tests worse"]);
    expect(stuckSignals(round("a", null, rev()), round("b", 4, rev()))).toEqual([]);
    expect(stuckSignals(round("a", 5, rev()), round("b", null, rev()))).toEqual([]);
  });

  it("stuck: none on first round", () => {
    expect(stuckSignals(null, round("d", 5, rev(f("R1.1", "t"))))).toEqual([]);
  });

  it("stuck: an empty where never counts as a repeat", () => {
    const prev = round("a", 5, rev(f("R1.1", "First", "")));
    expect(stuckSignals(prev, round("b", 5, rev(f("R2.1", "Second", "  "))))).toEqual([]);
  });
});
