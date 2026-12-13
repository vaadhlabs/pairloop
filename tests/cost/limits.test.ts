import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { FakeAgent } from "../../src/agents/fake.js";
import { PRESETS } from "../../src/agents/presets.js";
import type { AgentTask } from "../../src/agents/types.js";
import { runSolo } from "../../src/bench/solo.js";
import { configSchema, type Config, type RoleConfig } from "../../src/config/schema.js";
import { addDaySpend, beforeCall, dayCapReached, remainingCash, SpendCapReached, unpricedNote } from "../../src/cost/limits.js";
import type { StepContext } from "../../src/steps/plan.js";

let dir: string;
let runDir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "limits-"));
  runDir = join(dir, ".pairloop", "runs", "r1");
  await mkdir(runDir, { recursive: true });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const cfg = (limits: Config["limits"], extra: Record<string, unknown> = {}): Config => configSchema.parse({ version: 1, roles: { planner: { agent: "claude-code" }, implementer: { agent: "codex" }, reviewer: { agent: "claude-code" }, escalation: "none" }, limits, ...extra });
const ctxOf = (config: Config): Pick<StepContext, "config" | "runDir" | "root" | "project" | "workspace"> => ({ config, runDir, root: dir });
const logCash = (cash: number | null) =>
  writeFile(join(runDir, "log.jsonl"), JSON.stringify({ role: "implementer", agent: "x", step: "build", started: "", ended: "", exit: 0, cost_usd: 1, cash_usd: cash, priced: "tool" }) + "\n", { flag: "a" });
const today = () => {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const stateDir = () => join(dir, ".pairloop");

describe("limits", () => {
  test("the config takes positive numbers only, and defaults to none", () => {
    expect(cfg({}).limits).toEqual({});
    expect(() => cfg({ run_usd: 0 })).toThrow();
    expect(() => cfg({ day_usd: -1 })).toThrow();
  });

  test("remainingCash is null with no cap, and the smaller of what's left in the run and the day", async () => {
    expect(await remainingCash(ctxOf(cfg({})))).toBeNull();
    await logCash(0.4);
    expect(await remainingCash(ctxOf(cfg({ run_usd: 1 })))).toBeCloseTo(0.6);
    expect(await remainingCash(ctxOf(cfg({ day_usd: 5 })))).toBeCloseTo(5);
    await addDaySpend(stateDir(), 4.8);
    expect(await remainingCash(ctxOf(cfg({ run_usd: 1, day_usd: 5 })))).toBeCloseTo(0.2);
    expect(await remainingCash(ctxOf(cfg({ run_usd: 1, day_usd: 6 })))).toBeCloseTo(0.6);
  });

  test("addDaySpend keeps both amounts when two runs add at once", async () => {
    const [a, b] = await Promise.all([addDaySpend(stateDir(), 0.5), addDaySpend(stateDir(), 0.25)]);
    expect(Math.max(a, b)).toBeCloseTo(0.75);
    expect(JSON.parse(await readFile(join(stateDir(), "spend", today() + ".json"), "utf8")).cash_usd).toBeCloseTo(0.75);
    await Promise.all(Array.from({ length: 12 }, () => addDaySpend(stateDir(), 0.1)));
    expect(JSON.parse(await readFile(join(stateDir(), "spend", today() + ".json"), "utf8")).cash_usd).toBeCloseTo(1.95);
    expect((await readdir(join(stateDir(), "spend"))).sort()).toEqual([today() + ".json"]);
  });

  test("a new day starts at zero", async () => {
    await addDaySpend(stateDir(), 3, new Date(2026, 0, 1, 12));
    expect(await addDaySpend(stateDir(), 1, new Date(2026, 0, 2, 12))).toBe(1);
    expect(JSON.parse(await readFile(join(stateDir(), "spend", "2026-01-01.json"), "utf8")).cash_usd).toBe(3);
  });

  test("a call is refused once the cap has no room, and says which cap", async () => {
    await logCash(1.2);
    await expect(beforeCall(ctxOf(cfg({ run_usd: 1 })), undefined, "x")).rejects.toThrow(
      "spend cap reached: $1.20 of the $1.00 run cap; raise limits.run_usd to continue",
    );
    await expect(beforeCall(ctxOf(cfg({ run_usd: 1 })), undefined, "x")).rejects.toBeInstanceOf(SpendCapReached);
    expect(await beforeCall(ctxOf(cfg({})), undefined, "x")).toEqual({});
  });

  test("login calls never count toward a cap", async () => {
    await logCash(0); // what a login call logs
    await logCash(0);
    expect(await remainingCash(ctxOf(cfg({ run_usd: 1 })))).toBe(1);
    expect(await beforeCall(ctxOf(cfg({ run_usd: 1 })), { auth: "login" } as RoleConfig, "x")).toEqual({});
  });

  test("an api_key call gets what's left as its budget", async () => {
    await logCash(0.4);
    expect((await beforeCall(ctxOf(cfg({ run_usd: 1 })), { auth: "api_key" } as RoleConfig, "x")).budgetUsd).toBeCloseTo(0.6);
  });

  test("claude gets --max-budget-usd with what's left, in two decimals", () => {
    const task = { role: "implementer", mode: "edit", cwd: dir, runDir, promptFile: "p", systemText: "", timeoutMs: 1, budgetUsd: 0.6 } as AgentTask;
    const argv = (t: AgentTask, auth: "api_key" | "login") => PRESETS["claude-code"]!.argv(t, { agent: "claude-code", auth } as RoleConfig);
    const a = argv(task, "api_key");
    expect(a[a.indexOf("--max-budget-usd") + 1]).toBe("0.60");
    const tiny = argv({ ...task, budgetUsd: 0.0004 }, "api_key");
    expect(tiny[tiny.indexOf("--max-budget-usd") + 1]).toBe("0.01");
    const { budgetUsd: _, ...bare } = task;
    expect(argv(bare as AgentTask, "api_key")).not.toContain("--max-budget-usd");
    expect(argv(task, "login")).not.toContain("--max-budget-usd");
  });

  test("an endpoint call is refused when its worst case passes what's left; an unpriced or local one never is", async () => {
    await logCash(0.99);
    const priced = { endpoint: "https://x.example/v1", model: "claude-sonnet-5-5", auth: "login" } as RoleConfig;
    // 16000 tokens out at $10 per million is $0.16
    await expect(beforeCall(ctxOf(cfg({ run_usd: 1 })), priced, "hello")).rejects.toBeInstanceOf(SpendCapReached);
    // there is room left, so the line says why it still refused
    await expect(beforeCall(ctxOf(cfg({ run_usd: 1 })), priced, "hello")).rejects.toThrow(
      "spend cap reached: $0.99 of the $1.00 run cap, and the next call could cost up to $0.16; raise limits.run_usd to continue",
    );
    const room = cfg({ run_usd: 1.5 });
    expect(await beforeCall(ctxOf(room), priced, "hello")).toEqual({});
    const unpriced = { ...priced, model: "mystery-model" } as RoleConfig;
    expect(await beforeCall(ctxOf(cfg({ run_usd: 1 })), unpriced, "hello")).toEqual({});
    const local = { endpoint: "http://localhost:11434/v1", model: "claude-sonnet-5-5", auth: "login" } as RoleConfig;
    expect(await beforeCall(ctxOf(cfg({ run_usd: 1 })), local, "hello")).toEqual({});
  });

  test("a solo arm refuses its call at the day cap, with the cap's line", async () => {
    await mkdir(join(dir, ".pairloop"), { recursive: true });
    await writeFile(
      join(dir, ".pairloop", "config.yaml"),
      ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }", "  reviewer: { agent: claude-code }", "  escalation: none", "limits: { day_usd: 1 }", ""].join("\n"),
    );
    await addDaySpend(stateDir(), 1);
    const agent = new FakeAgent([{ write: { "a.txt": "x" } }]);
    const r = await runSolo(dir, "write a", { agents: { planner: null, reviewer: null, escalation: null, implementer: agent } });
    expect(r.exitCode).toBe(1);
    expect(r.error).toBe("spend cap reached: $1.00 of the $1.00 day cap; raise limits.day_usd to continue");
    expect(r.blocked).toBe(r.error);
  });

  test("a solo arm given a spend folder counts against that folder's day ledger", async () => {
    await mkdir(join(dir, ".pairloop"), { recursive: true });
    await writeFile(
      join(dir, ".pairloop", "config.yaml"),
      ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }", "  reviewer: { agent: claude-code }", "  escalation: none", "limits: { day_usd: 1 }", ""].join("\n"),
    );
    const elsewhere = join(dir, "project-state");
    await addDaySpend(elsewhere, 1);
    const agent = () => ({ planner: null, reviewer: null, escalation: null, implementer: new FakeAgent([{ write: { "a.txt": "x" } }]) });
    expect((await runSolo(dir, "write a", { agents: agent() })).exitCode).toBe(0);
    expect((await runSolo(dir, "write a", { agents: agent(), spendDir: elsewhere })).blocked).toBe("spend cap reached: $1.00 of the $1.00 day cap; raise limits.day_usd to continue");
  });

  test("dayCapReached says today's spend once it reaches the day cap, and nothing without one", async () => {
    expect(await dayCapReached(cfg({ run_usd: 1 }), stateDir())).toBeNull();
    await addDaySpend(stateDir(), 0.5);
    expect(await dayCapReached(cfg({ day_usd: 1 }), stateDir())).toBeNull();
    await addDaySpend(stateDir(), 0.5);
    expect(await dayCapReached(cfg({ day_usd: 1 }), stateDir())).toEqual({ spent: 1, limit: 1 });
  });

  test("unpricedNote names a cash role under a cap whose calls can't be priced", () => {
    const roles = (implementer: Record<string, unknown>) => ({ roles: { planner: { agent: "claude-code" }, implementer, reviewer: { agent: "claude-code" }, escalation: "none" } });
    const note = (implementer: Record<string, unknown>, limits: Config["limits"] = { day_usd: 5 }, extra: Record<string, unknown> = {}) =>
      unpricedNote(cfg(limits, { ...roles(implementer), ...extra }), "implementer");
    const cursor = { agent: "cursor-agent", auth: "api_key", api_key_env: "K" };
    expect(note(cursor)).toBe("implementer (cursor-agent) can't be priced, so its calls don't count toward limits; set its model and add that under prices:");
    expect(note({ ...cursor, model: "mystery-model" })).toBe("implementer (mystery-model) can't be priced, so its calls don't count toward limits; add it under prices:");
    expect(note({ ...cursor, model: "mystery-model" }, { day_usd: 5 }, { prices: { "mystery-model": { input: 1, output: 2 } } })).toBeNull();
    expect(note({ ...cursor, model: "claude-sonnet-5-5" })).toBeNull();
    // claude reports what each call cost
    expect(note({ agent: "claude-code", auth: "api_key", api_key_env: "K" })).toBeNull();
    // no cap, a login, a local endpoint: nothing to say
    expect(note(cursor, {})).toBeNull();
    expect(note({ agent: "cursor-agent" })).toBeNull();
    expect(note({ endpoint: "http://localhost:11434/v1", model: "qwen" })).toBeNull();
    expect(note({ endpoint: "https://llm.example/v1", model: "qwen" })).toBe("implementer (qwen) can't be priced, so its calls don't count toward limits; add it under prices:");
  });
});
