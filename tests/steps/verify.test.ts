import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { configSchema } from "../../src/config/schema.js";
import type { StepContext } from "../../src/steps/plan.js";
import type { Finding, Review } from "../../src/steps/review.js";
import { checkRulesText, isAllowedCheck, verifyFindings } from "../../src/steps/verify.js";
import { makeRepo } from "../helpers/repo.js";

const scriptDir = mkdtempSync(join(tmpdir(), "pairloop-verify-scripts-"));
let repo: Awaited<ReturnType<typeof makeRepo>>;
let runDir: string;
beforeEach(async () => {
  repo = await makeRepo();
  runDir = join(repo.root, ".pairloop", "run");
  await mkdir(runDir, { recursive: true });
});
afterEach(() => repo.cleanup());

function ctx(extra: Record<string, unknown> = {}): StepContext {
  return {
    root: repo.root,
    members: [{ name: "", repo: repo.root, tree: repo.root, links: [] }],
    runDir,
    config: configSchema.parse({
      version: 1,
      roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" } },
      verify: { allow: ["node"] },
      ...extra,
    }),
    status: { id: "run1", prompt: "p" } as StepContext["status"],
    agents: { planner: null, implementer: null, reviewer: null, escalation: null },
    log: () => {},
  };
}

const finding = (id: string, check?: string, severity: Finding["severity"] = "must_fix"): Finding => ({
  id,
  severity,
  title: `t ${id}`,
  where: "a.ts:1",
  problem: "p",
  why: "w",
  fix: "f",
  ...(check !== undefined ? { check } : {}),
});
const review = (findings: Finding[]): Review => ({ verdict: "fix", summary: "s", prompt_issues: [], plan_issues: [], findings, previous: [] });
// Checks may not contain parentheses, so snippets go in a script file outside the repo.
let scriptN = 0;
const js = (code: string) => {
  const file = join(scriptDir, `s${scriptN++}.cjs`);
  writeFileSync(file, code);
  return `node ${file}`;
};

describe("verify", () => {
  it("verify: passing check demotes to should_fix as evidence against it, not unverified", async () => {
    const r = await verifyFindings(ctx(), review([finding("R1.1", js("process.exit(0)"))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", verify_note: "check passed on current code" });
    expect(r.findings[0]!.unverified).toBeUndefined();
    expect(await readFile(join(runDir, "round-1.md"), "utf8")).toContain("R1.1 t R1.1 (check passed on current code)");
    const saved = JSON.parse(await readFile(join(runDir, "findings-1.json"), "utf8"));
    expect(saved.findings[0].severity).toBe("should_fix");
    const log = JSON.parse((await readFile(join(runDir, "log.jsonl"), "utf8")).trim());
    expect(log).toMatchObject({ role: "verify", agent: "shell", step: "review", exit: 0, note: "R1.1" });
  });

  it("verify: failing check stays must_fix", async () => {
    const r = await verifyFindings(ctx(), review([finding("R1.1", js("process.exit(1)"))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "must_fix" });
    expect(r.findings[0]!.unverified).toBeUndefined();
  });

  it("verify: timed out check is demoted", async () => {
    const r = await verifyFindings(ctx({ tests: { timeout_s: 0.3 } }), review([finding("R1.1", js("setTimeout(function(){},60000)"))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "check timed out" });
  });

  it("verify: disallowed command demoted without running", async () => {
    const marker = join(repo.root, "marker-a");
    const r = await verifyFindings(ctx(), review([finding("R1.1", `touch ${marker}`)]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "check not on allow list" });
    expect(existsSync(marker)).toBe(false);
  });

  it("verify: chained command rejected", async () => {
    const marker = join(repo.root, "marker-b");
    const r = await verifyFindings(ctx(), review([finding("R1.1", `${js("process.exit(1)")} && touch ${marker}`)]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true });
    expect(existsSync(marker)).toBe(false);
  });

  it("verify: finding without a check is demoted", async () => {
    const r = await verifyFindings(ctx(), review([finding("R1.1")]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "no check given" });
  });

  it("verify: cap keeps first five", async () => {
    const fs = Array.from({ length: 7 }, (_, i) => finding(`R1.${i + 1}`, js("process.exit(1)")));
    const r = await verifyFindings(ctx(), review(fs), 1);
    expect(r.findings.map((f) => f.severity)).toEqual([...Array(5).fill("must_fix"), "should_fix", "should_fix"]);
    // the checks past the cap never run, and the demoted findings say why
    const log = (await readFile(join(runDir, "log.jsonl"), "utf8")).trim().split("\n");
    expect(log).toHaveLength(5);
    expect(r.findings[5]).toMatchObject({ verify_note: "over the must-fix cap" });
    expect(r.findings[5]!.unverified).toBeUndefined();
  });

  it("verify: verify_findings false applies only the cap", async () => {
    const fs = Array.from({ length: 3 }, (_, i) => finding(`R1.${i + 1}`, "rm -rf nothing"));
    const r = await verifyFindings(ctx({ loop: { verify_findings: false, max_must_fix: 2 } }), review(fs), 1);
    expect(r.findings.map((f) => f.severity)).toEqual(["must_fix", "must_fix", "should_fix"]);
    expect(r.findings.every((f) => f.unverified === undefined)).toBe(true);
    expect(r.findings[2]!.verify_note).toBe("over the must-fix cap");
  });

  it.each([
    ["&", (m: string) => `${js("process.exit(1)")} & touch ${m}`],
    ["(", (m: string) => `${js("process.exit(1)")} (touch ${m})`],
    [")", (m: string) => `${js("process.exit(1)")} ) touch ${m}`],
    ["$", (m: string) => `${js("process.exit(1)")} $(touch ${m})`],
  ])("verify: %s rejected, nothing ran", async (_c, mk) => {
    const marker = join(repo.root, "marker-c");
    const r = await verifyFindings(ctx(), review([finding("R1.1", mk(marker))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "check not on allow list" });
    await new Promise((res) => setTimeout(res, 300));
    expect(existsSync(marker)).toBe(false);
  });

  it("verify: exit 127 means the check did not run", async () => {
    const r = await verifyFindings(ctx(), review([finding("R1.1", js("process.exit(127)"))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "check did not run" });
    const r2 = await verifyFindings(ctx(), review([finding("R1.1", js("process.exit(126)"))]), 1);
    expect(r2.findings[0]).toMatchObject({ verify_note: "check did not run" });
  });

  it("verify: a check that changes files is demoted and undone", async () => {
    const file = join(repo.root, "made-by-check.txt");
    const code = `require('fs').writeFileSync('made-by-check.txt','x');require('fs').writeFileSync('README.md','changed');process.exit(1)`;
    const r = await verifyFindings(ctx(), review([finding("R1.1", js(code))]), 1);
    expect(r.findings[0]).toMatchObject({ severity: "should_fix", unverified: true, verify_note: "check changed files" });
    expect(existsSync(file)).toBe(false);
    expect(await readFile(join(repo.root, "README.md"), "utf8")).toBe("# test\n");
  });

  it("verify: abort throws and leaves the round files alone", async () => {
    const ac = new AbortController();
    ac.abort();
    const c = { ...ctx(), signal: ac.signal };
    await expect(verifyFindings(c, review([finding("R1.1", js("process.exit(1)"))]), 1)).rejects.toThrow("aborted");
    expect(existsSync(join(runDir, "findings-1.json"))).toBe(false);
    expect(existsSync(join(runDir, "round-1.md"))).toBe(false);
  });

  it("verify: checkRulesText lists the prefixes", () => {
    const t = checkRulesText(["npm test", "pytest"]);
    expect(t).toContain("`npm test`");
    expect(t).toContain("`pytest`");
    expect(t).toContain("2>&1");
  });

  it("verify: isAllowedCheck prefix and metacharacters", () => {
    const allow = ["npm test"];
    expect(isAllowedCheck("npm test", allow)).toBe(true);
    expect(isAllowedCheck("  npm test -- a.spec.ts  ", allow)).toBe(true);
    expect(isAllowedCheck("npm testing", allow)).toBe(false);
    for (const bad of ["npm test & ls", "npm test (ls)", "npm test $HOME", "npm test 2>&1", "npm test)", "npm test; ls", "npm test && ls", "npm test || ls", "npm test | cat", "npm test `ls`", "npm test $(ls)", "npm test > f", "npm test < f", "npm test\nls"]) {
      expect(isAllowedCheck(bad, allow)).toBe(false);
    }
  });
});
