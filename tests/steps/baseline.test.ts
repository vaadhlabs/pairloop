import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { environmentFailure } from "../../src/steps/baseline.js";
import type { TestResult } from "../../src/steps/tests.js";

const failed = (outputTail: string, exitCode = 1): TestResult => ({ ran: true, exitCode, passed: null, failed: null, timedOut: false, outputTail });

describe("environmentFailure", () => {
  it("baseline: a pnpm monorepo whose packages have no node_modules (vitest: command not found) couldn't run", () => {
    const out = readFileSync(join(import.meta.dirname, "..", "fixtures", "baseline", "pnpm-vitest-missing.txt"), "utf8");
    expect(environmentFailure(failed(out))).toBe(true);
  });

  it.each([
    ["sh: vitest: command not found", 127],
    ["sh: 1: vitest: not found", 127],
    ["zsh: command not found: pytest", 127],
    ["/bin/sh: line 1: jest: command not found", 127],
    ["'vitest' is not recognized as an internal or external command,", 1],
    ["env: 'node': No such file or directory", 127],
    ["Error: spawn vitest ENOENT", 1],
    [" WARN   Local package.json exists, but node_modules missing, did you mean to install?", 1],
    ["Error: Cannot find module 'vitest'\nRequire stack:", 1],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from /repo/vitest.config.ts", 1],
    ["Error: Cannot find module '/repo/node_modules/vitest/vitest.mjs'", 1],
    ["/usr/bin/python3: No module named pytest", 1],
    ["E   ModuleNotFoundError: No module named 'requests'", 2],
    ['npm error Missing script: "test"', 1],
    [" ERR_PNPM_NO_SCRIPT  Missing script: test", 1],
    ['error Command "test" not found.', 1],
    ["npm error code ENOENT\nnpm error syscall open\nnpm error path /repo/package.json", 254],
  ])("baseline: %j says the tests couldn't run", (out, code) => {
    expect(environmentFailure(failed(out, code))).toBe(true);
  });

  it.each([
    ["FAIL test/sum.test.ts > adds\nAssertionError: expected 3 to be 4\nTests: 1 failed, 4 passed"],
    ["Error: Cannot find module './new-feature.js' from 'test/feature.test.js'"],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/repo/src/parse.js' imported from /repo/test/parse.test.js"],
    ["Error: ENOENT: no such file or directory, open 'fixtures/report.json'"],
    ["expected response 'Not Found' to equal 'OK'\nError: not found"],
  ])("baseline: %j is an ordinary test failure", (out) => {
    expect(environmentFailure(failed(out))).toBe(false);
  });

  it("baseline: passing tests and a timeout are not environment failures", () => {
    expect(environmentFailure({ ...failed("sh: vitest: command not found"), exitCode: 0 })).toBe(false);
    expect(environmentFailure({ ...failed("still running"), exitCode: null, timedOut: true })).toBe(false);
  });

  it("baseline: a workspace run counts when any failing member couldn't run; a passing member's output doesn't count", () => {
    const member = (name: string, exitCode: number, outputTail: string) => ({ name, command: "npm test", exitCode, passed: null, failed: null, timedOut: false, outputTail });
    const ws = (...members: ReturnType<typeof member>[]): TestResult => ({ ...failed(""), members });
    expect(environmentFailure(ws(member("api", 1, "AssertionError"), member("web", 127, "sh: vitest: command not found")))).toBe(true);
    expect(environmentFailure(ws(member("api", 1, "AssertionError"), member("web", 0, "sh: vitest: command not found")))).toBe(false);
  });
});
