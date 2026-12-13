import { describe, expect, it } from "vitest";
import type { Finding, Review } from "../../src/steps/review.js";
import { stuckSignals } from "../../src/steps/stuck.js";
import { MAX_FAILING_NAMES, type TestResult } from "../../src/steps/tests.js";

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

  it("stuck: the same failing tests after a fix round", () => {
    let n = 0;
    const failing = (names: string[] | undefined, passed = 5) => ({ diff: String(++n), tests: { ...tests(passed), ...(names ? { failing: names } : {}) }, review: rev() });
    expect(stuckSignals(failing(["a > b", "c"]), failing(["c", "a > b"]))).toContain("same tests failing");
    // a different set, an empty one, or no names at all says nothing
    expect(stuckSignals(failing(["a > b", "c"]), failing(["c"]))).toEqual([]);
    expect(stuckSignals(failing(["a"]), failing(["a", "d"]))).toEqual([]);
    expect(stuckSignals(failing([]), failing([]))).toEqual([]);
    expect(stuckSignals(failing(undefined), failing(["a"]))).toEqual([]);
    // worse tests already say it
    expect(stuckSignals(failing(["a"], 5), failing(["a"], 4))).toEqual(["tests worse"]);
  });

  it("stuck: a workspace's failing tests are compared by member and name", () => {
    const member = (name: string, failing: string[]) => ({ name, command: "t", exitCode: 1, passed: 1, failed: 1, timedOut: false, outputTail: "", failing });
    const ws = (diff: string, ...members: ReturnType<typeof member>[]) => ({ diff, tests: { ...tests(2), members }, review: rev() });
    expect(stuckSignals(ws("a", member("api", ["x"]), member("web", ["y"])), ws("b", member("web", ["y"]), member("api", ["x"])))).toEqual(["same tests failing"]);
    expect(stuckSignals(ws("a", member("api", ["x"])), ws("b", member("web", ["x"])))).toEqual([]);
  });

  it("stuck: the same names with a different number failing, or a list at the cap, is not the same tests failing", () => {
    let n = 0;
    const r = (names: string[], failed: number | null, passed = 5) => ({ diff: String(++n), tests: { ...tests(passed), failed, failing: names }, review: rev() });
    expect(stuckSignals(r(["a"], 3), r(["a"], 2))).toEqual([]);
    expect(stuckSignals(r(["a"], null), r(["a"], null))).toEqual([]);
    // 30 names may stand for different sets of 40 and 45 failures, even with more passing
    const thirty = Array.from({ length: MAX_FAILING_NAMES }, (_, i) => `t${i}`);
    expect(stuckSignals(r(thirty, 40, 5), r(thirty, 40, 9))).toEqual([]);
    expect(stuckSignals(r(thirty.slice(1), 29), r(thirty.slice(1), 29))).toEqual(["same tests failing"]);
    const member = (failing: string[]) => ({ name: "api", command: "t", exitCode: 1, passed: 1, failed: 40, timedOut: false, outputTail: "", failing });
    const ws = () => ({ diff: String(++n), tests: { ...tests(2), failed: 40, members: [member(thirty)] }, review: rev() });
    expect(stuckSignals(ws(), ws())).toEqual([]);
  });
});
