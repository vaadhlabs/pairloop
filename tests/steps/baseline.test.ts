import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { environmentFailure, testsCouldNotRun, timeoutLine } from "../../src/steps/baseline.js";
import type { TestResult } from "../../src/steps/tests.js";

/**
 * A project the classifier looks at: a pnpm monorepo whose root declares vitest, with a workspace package
 * @acme/utils, a Python package `myapp`, and `src/tools.py`.
 */
const project = mkdtempSync(join(tmpdir(), "pairloop-env-"));
mkdirSync(join(project, ".git"));
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "root", devDependencies: { vitest: "^5.0.0", "@types/node": "^22" }, dependencies: { lodash: "^4" } }));
writeFileSync(join(project, "pnpm-workspace.yaml"), "packages:\n  - 'packages/*'\n");
mkdirSync(join(project, "packages", "utils"), { recursive: true });
writeFileSync(join(project, "packages", "utils", "package.json"), JSON.stringify({ name: "@acme/utils" }));
mkdirSync(join(project, "myapp"));
mkdirSync(join(project, "src"));
writeFileSync(join(project, "src", "tools.py"), "");
afterAll(() => rmSync(project, { recursive: true, force: true }));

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
    ["Error: Cannot find module '/repo/node_modules/vitest/vitest.mjs'", 1],
    ["/usr/bin/python3: No module named pytest", 1],
    ["E   ModuleNotFoundError: No module named 'requests'", 2],
    // GNU env names itself by path
    ["/usr/bin/env: 'python3': No such file or directory", 1],
    // exit code 127 is the shell's "command not found", whatever the words
    ["make: pytest: No such file or directory", 127],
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

  it.each([
    ["Error: Cannot find module 'vitest'\nRequire stack:"],
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'vitest' imported from /repo/vitest.config.ts"],
    ["Error: Cannot find module 'lodash/fp'"],
    ["Error: Cannot find module '@types/node/fs'"],
    // a workspace package that isn't linked yet
    ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package '@acme/utils' imported from /repo/apps/web/x.ts"],
  ])("baseline: %j names a package the project declares, so it isn't installed", (out) => {
    expect(testsCouldNotRun(out, { exitCode: 1, dir: project })).toBe(true);
  });

  it("baseline: run inside a monorepo package, the root's workspace packages count; the root's own dependencies don't", () => {
    const pkg = join(project, "packages", "utils");
    expect(testsCouldNotRun("Cannot find package '@acme/utils' imported from x.ts", { exitCode: 1, dir: pkg })).toBe(true);
    // the nearest package.json (this package's) doesn't declare vitest
    expect(testsCouldNotRun("Error: Cannot find module 'vitest'", { exitCode: 1, dir: pkg })).toBe(false);
  });

  it.each([
    // the project's own files, under any of the usual spellings: the prompt may be to write them
    ["Error: Cannot find module './slugify'"],
    ["Error: Cannot find module '../lib/slugify'"],
    ["Error: Cannot find module '@/lib/slugify'"],
    ["Error: Cannot find module '~/lib/slugify'"],
    ["Error [ERR_PACKAGE_IMPORT_NOT_DEFINED]: Cannot find module '#internal/slugify'"],
    ["Error: Cannot find module '/repo/src/slugify.js'"],
    // a package the project doesn't declare: a test may only print the message, or the prompt may be to add it
    ['Expected: "Cannot find module \'left-pad\'"\nReceived: undefined'],
    ["Error: Cannot find module 'node:sqlite3'"],
    // Python: the top-level name is the project's own folder, or a module under src/
    ["E   ModuleNotFoundError: No module named 'myapp.slugify'"],
    ["E   ModuleNotFoundError: No module named 'tools'"],
    ["AssertionError: expected 1 to equal 2"],
  ])("baseline: %j is the project's own business, so the run carries on", (out) => {
    expect(testsCouldNotRun(out, { exitCode: 1, dir: project })).toBe(false);
  });

  it("baseline: a package or module can't be judged without the project; a bare package then carries on, Python stops", () => {
    expect(testsCouldNotRun("Error: Cannot find module 'vitest'", { exitCode: 1 })).toBe(false);
    expect(testsCouldNotRun("E   ModuleNotFoundError: No module named 'myapp.slugify'", { exitCode: 1 })).toBe(true);
    expect(testsCouldNotRun("E   ModuleNotFoundError: No module named 'requests'", { exitCode: 1, dir: project })).toBe(true);
  });

  it("baseline: a result judged on its whole output keeps that verdict, whatever its tail says", () => {
    expect(environmentFailure({ ...failed("AssertionError: expected 1 to equal 2"), environment: true })).toBe(true);
    expect(environmentFailure({ ...failed("sh: vitest: command not found"), environment: false })).toBe(false);
  });

  it("baseline: the timeout line names tests.command for one repo, and each member that timed out in a workspace", () => {
    const counts = { ran: true, exitCode: null, passed: null, failed: null, timedOut: true };
    expect(timeoutLine(counts, 30)).toBe(
      "Your tests didn't finish within 30s before any change (a watch mode or a hang?). Fix tests.command (for example add --run, or CI=1), or raise tests.timeout_s.",
    );
    const m = (name: string, timedOut: boolean) => ({ name, command: "npm test", exitCode: timedOut ? null : 0, passed: null, failed: null, timedOut });
    expect(timeoutLine({ ...counts, members: [m("api", true), m("web", false)] }, 5)).toBe(
      "Your tests in api didn't finish within 5s before any change (a watch mode or a hang?). Fix api's test command (for example add --run, or CI=1), or raise tests.timeout_s.",
    );
    expect(timeoutLine({ ...counts, members: [m("api", true), m("web", true)] }, 5)).toContain("in api and web didn't finish within 5s");
    expect(timeoutLine({ ...counts, members: [m("api", true), m("web", true)] }, 5)).toContain("Fix their test command");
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
