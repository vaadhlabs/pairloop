import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema } from "../../src/config/schema.js";
import type { StepContext } from "../../src/steps/plan.js";
import { failingTestNames, parseCounts, runTests } from "../../src/steps/tests.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

function ctx(command: string | null, timeout_s?: number): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: configSchema.parse({
      version: 1,
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
      tests: { command, ...(timeout_s ? { timeout_s } : {}) },
    }),
    status: { prompt: "p" } as StepContext["status"],
    agents: { planner: null, implementer: null, reviewer: null, escalation: null },
    log: () => {},
  };
}

const node = (js: string) => `node -e ${JSON.stringify(js)}`;

describe("tests", () => {
  it("tests: null command gives ran false", async () => {
    const r = await runTests(ctx(null), 1);
    expect(r).toEqual({ ran: false, exitCode: null, passed: null, failed: null, timedOut: false, outputTail: "" });
  });

  it("tests: vitest summary parsed", async () => {
    const r = await runTests(ctx(node(`console.log(" Tests  2 failed | 5 passed (7)"); process.exit(1)`)), 2);
    expect(r).toMatchObject({ ran: true, exitCode: 1, passed: 5, failed: 2, timedOut: false });
    expect(await readFile(join(runDir, "tests-2.txt"), "utf8")).toContain("5 passed");
    const log = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(log).toMatchObject({ role: "tests", agent: "shell", step: "test", exit: 1 });
  });

  it("tests: pytest summary parsed", async () => {
    const r = await runTests(ctx(node(`console.log("=== 1 failed, 4 passed in 0.12s ===")`)), 1);
    expect(r).toMatchObject({ exitCode: 0, passed: 4, failed: 1 });
  });

  it("tests: timeout reported", async () => {
    const r = await runTests(ctx(node(`console.log("started"); setTimeout(() => {}, 60000)`), 0.5), 1);
    expect(r.timedOut).toBe(true);
    expect(r.ran).toBe(true);
    expect(r.outputTail).toContain("started");
  });

  it("tests: tail is the last 200 lines, file holds all", async () => {
    const r = await runTests(ctx(node(`for (let i = 1; i <= 300; i++) console.log("line " + i)`)), 1);
    const tail = r.outputTail.split("\n");
    expect(tail).toHaveLength(200);
    expect(tail[0]).toBe("line 101");
    expect((await readFile(join(runDir, "tests-1.txt"), "utf8")).split("\n")[0]).toBe("line 1");
  });
});

describe("tail bounds", () => {
  it("tests: a huge single line is cut in the tail, kept in the file", async () => {
    const r = await runTests(ctx(node(`console.log("z".repeat(3000000))`)), 1);
    expect(r.outputTail.length).toBeLessThan(2100);
    expect(r.outputTail).toContain("[line cut]");
    expect((await readFile(join(runDir, "tests-1.txt"), "utf8")).length).toBeGreaterThanOrEqual(3_000_000);
  });
});

describe("parseCounts", () => {
  it("reads jest, cargo and go summaries, the last one wins", () => {
    expect(parseCounts("Tests:       1 failed, 4 passed, 5 total")).toEqual({ passed: 4, failed: 1 });
    expect(parseCounts("test result: ok. 3 passed; 0 failed; 0 ignored\ntest result: FAILED. 7 passed; 2 failed;")).toEqual({ passed: 7, failed: 2 });
    expect(parseCounts("ok  \ta\t0.1s\nFAIL\tb\t0.2s\nok  \tc\t0.1s\nFAIL")).toEqual({ passed: 2, failed: 1 });
    expect(parseCounts("nothing useful")).toEqual({ passed: null, failed: null });
  });

  it("reads node --test, bun test and mocha summaries", () => {
    expect(parseCounts("TAP version 13\nok 1 - a\n1..5\n# tests 5\n# suites 0\n# pass 4\n# fail 1\n# cancelled 0\n# duration_ms 40")).toEqual({ passed: 4, failed: 1 });
    expect(parseCounts("✔ a (1ms)\nℹ tests 3\nℹ pass 3\nℹ fail 0\nℹ duration_ms 9")).toEqual({ passed: 3, failed: 0 });
    expect(parseCounts("bun test v1.1\n\n 6 pass\n 2 fail\n 14 expect() calls\nRan 8 tests across 2 files. [20.00ms]")).toEqual({ passed: 6, failed: 2 });
    expect(parseCounts("  thing\n    ✓ works\n\n  9 passing (30ms)\n  1 pending\n  2 failing\n\n  1) thing\n")).toEqual({ passed: 9, failed: 2 });
    expect(parseCounts("  12 passing (5ms)\n")).toEqual({ passed: 12, failed: 0 });
  });
});

describe("failingTestNames", () => {
  it("finds vitest, pytest and go failures", () => {
    expect(failingTestNames(" FAIL  tests/a.test.ts > adds\nFAILED tests/test_b.py::test_x - assert\n--- FAIL: TestC (0.00s)")).toEqual([
      "tests/a.test.ts > adds",
      "tests/test_b.py::test_x",
      "TestC",
    ]);
  });
  it("finds jest marks and cargo failures, each name once, at most 30", () => {
    expect(failingTestNames("  ✕ subtracts (3 ms)\n  × multiplies\ntest mod::t ... FAILED\ntest mod::t ... FAILED")).toEqual(["subtracts", "multiplies", "mod::t"]);
    const many = Array.from({ length: 40 }, (_, i) => `FAILED t${i}`).join("\n");
    expect(failingTestNames(many)).toHaveLength(30);
  });
});
