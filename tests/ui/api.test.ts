import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/load.js";
import { STARTER_RULES } from "../../src/rules/templates.js";
import { acquireLock, createRun, writeStatus, type Status } from "../../src/run/store.js";
import { startUiServer } from "../../src/ui/server.js";
import { writeConfig } from "../commands/helpers.js";
import { makeRepo } from "../helpers/repo.js";
import { finishedRun } from "../commands/worktree-run.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let ui: Awaited<ReturnType<typeof startUiServer>>;
beforeEach(async () => {
  repo = await makeRepo();
  await writeConfig(repo.root);
  ui = await startUiServer(repo.root);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await ui.close();
  await repo.cleanup();
});

const api = async (method: string, path: string, body?: unknown) => {
  const origin = new URL(ui.url).origin;
  const res = await fetch(`${origin}${path}`, {
    method,
    headers: { "x-pairloop-token": ui.token, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
};
const cfgPath = () => join(repo.root, ".pairloop", "config.yaml");

const status = (id: string, over: Partial<Status> = {}): Status => ({
  id, prompt: "p", state: "stopped", step: "review", round: 1, replans: 0, verdicts: ["fix"],
  snapshots: {}, started_at: "t", updated_at: "t", base_ref: "x", ...over,
});

describe("ui api", () => {
  it("ui: state never contains a key value", async () => {
    await writeConfig(repo.root, "");
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("planner: { agent: claude-code }", "planner: { agent: claude-code, api_key_env: PAIRLOOP_TEST_KEY }"));
    vi.stubEnv("PAIRLOOP_TEST_KEY", "sk-super-secret-value");
    const r = await api("GET", "/api/state");
    expect(r.status).toBe(200);
    const text = JSON.stringify(r.json);
    expect(text).not.toContain("sk-super-secret-value");
    expect(r.json.keys.planner).toEqual({ name: "PAIRLOOP_TEST_KEY", set: true });
    expect(r.json.config.roles.planner.agent).toBe("claude-code");
    expect(Object.keys(r.json.rules).sort()).toEqual(["escalation", "implementer", "planner", "reviewer", "shared"]);
  });

  it("ui: state shows an endpoint's user and password as ***, and saving it unedited keeps the stored address", async () => {
    const stored = "http://alice:s3cret@127.0.0.1:1/v1";
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("planner: { agent: claude-code }", `planner: { endpoint: "${stored}", model: m }`));
    const before = await readFile(cfgPath(), "utf8");
    const r = await api("GET", "/api/state");
    expect(JSON.stringify(r.json)).not.toContain("s3cret");
    expect(r.json.config.roles.planner.endpoint).toBe("http://***@127.0.0.1:1/v1");

    // unedited: the stored address is kept, byte for byte
    expect((await api("PUT", "/api/config", r.json.config)).status).toBe(200);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
    // another field changed, endpoint untouched: still the stored address
    const more = { ...r.json.config, loop: { ...r.json.config.loop, max_fix_rounds: 3 } };
    expect((await api("PUT", "/api/config", more)).status).toBe(200);
    expect((await loadConfig(repo.root)).roles.planner).toMatchObject({ endpoint: stored });
    // edited: saved as typed
    const edited = { ...r.json.config, roles: { ...r.json.config.roles, planner: { endpoint: "http://bob:n3w@127.0.0.1:2/v1", model: "m" } } };
    expect((await api("PUT", "/api/config", edited)).status).toBe(200);
    expect((await loadConfig(repo.root)).roles.planner).toMatchObject({ endpoint: "http://bob:n3w@127.0.0.1:2/v1" });
  });

  it("ui: editing an endpoint's path that still starts with ***@ keeps the stored userinfo", async () => {
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("planner: { agent: claude-code }", `planner: { endpoint: "http://alice:s3cret@127.0.0.1:1/v1", model: m }`));
    const r = await api("GET", "/api/state");
    const edited = { ...r.json.config, roles: { ...r.json.config.roles, planner: { endpoint: "http://***@127.0.0.1:1/v2", model: "m" } } };
    expect((await api("PUT", "/api/config", edited)).status).toBe(200);
    expect((await loadConfig(repo.root)).roles.planner).toMatchObject({ endpoint: "http://alice:s3cret@127.0.0.1:1/v2" });
  });

  it("ui: a ***@ endpoint on a new host or port is a field error and writes nothing", async () => {
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("planner: { agent: claude-code }", `planner: { endpoint: "http://alice:s3cret@127.0.0.1:1/v1", model: m }`));
    const before = await readFile(cfgPath(), "utf8");
    const r = await api("GET", "/api/state");
    for (const endpoint of ["http://***@example.com:1/v1", "https://***@127.0.0.1:1/v1", "http://***@127.0.0.1:2/v1"]) {
      const edited = { ...r.json.config, roles: { ...r.json.config.roles, planner: { endpoint, model: "m" } } };
      const res = await api("PUT", "/api/config", edited);
      expect(res.status).toBe(400);
      expect(res.json.errors).toEqual([{ path: "roles.planner.endpoint", message: "retype the user name and password for the new host" }]);
      expect(await readFile(cfgPath(), "utf8")).toBe(before);
    }
  });

  it("ui: a helper endpoint's user and password show as *** too, and saving it unedited keeps the stored address", async () => {
    const stored = "http://alice:s3cret@127.0.0.1:1/v1";
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("implementer: { agent: codex }", `implementer: { agent: claude-code, helper: { endpoint: "${stored}", model: m } }`));
    const before = await readFile(cfgPath(), "utf8");
    const r = await api("GET", "/api/state");
    expect(JSON.stringify(r.json)).not.toContain("s3cret");
    expect(r.json.config.roles.implementer.helper.endpoint).toBe("http://***@127.0.0.1:1/v1");

    expect((await api("PUT", "/api/config", r.json.config)).status).toBe(200);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
    // path edited, userinfo left masked: the stored userinfo comes back
    const moved = structuredClone(r.json.config);
    moved.roles.implementer.helper.endpoint = "http://***@127.0.0.1:1/v2";
    expect((await api("PUT", "/api/config", moved)).status).toBe(200);
    expect((await loadConfig(repo.root)).roles.implementer).toMatchObject({ helper: { endpoint: "http://alice:s3cret@127.0.0.1:1/v2" } });
    // a masked endpoint on a new host or port is refused, naming the helper field
    for (const endpoint of ["http://***@example.com:1/v1", "http://***@127.0.0.1:2/v1"]) {
      const other = structuredClone(r.json.config);
      other.roles.implementer.helper.endpoint = endpoint;
      const bad = await api("PUT", "/api/config", other);
      expect(bad.status).toBe(400);
      expect(bad.json.errors).toEqual([{ path: "roles.implementer.helper.endpoint", message: "retype the user name and password for the new host" }]);
    }
    // retyped in full: saved as typed
    const typed = structuredClone(r.json.config);
    typed.roles.implementer.helper.endpoint = "http://bob:n3w@127.0.0.1:3/v1";
    expect((await api("PUT", "/api/config", typed)).status).toBe(200);
    expect((await loadConfig(repo.root)).roles.implementer).toMatchObject({ helper: { endpoint: "http://bob:n3w@127.0.0.1:3/v1" } });
  });

  it("ui: invalid config returns field errors and leaves file unchanged", async () => {
    const before = await readFile(cfgPath(), "utf8");
    const cfg = await loadConfig(repo.root);
    const bad = { ...cfg, loop: { ...cfg.loop, max_fix_rounds: 9 } };
    const r = await api("PUT", "/api/config", bad);
    expect(r.status).toBe(400);
    expect(r.json.errors).toEqual([expect.objectContaining({ path: "loop.max_fix_rounds" })]);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
  });

  it("ui: save keeps YAML comments", async () => {
    await writeFile(
      cfgPath(),
      [
        "# team config, reviewed in git",
        "version: 1",
        "roles:",
        "  planner: { agent: claude-code } # the architect",
        "  implementer: { agent: codex }",
        "  reviewer: { agent: claude-code }",
        "  escalation: none",
        "loop:",
        "  max_fix_rounds: 2 # keep it small",
        "",
      ].join("\n"),
    );
    const cfg = await loadConfig(repo.root);
    const r = await api("PUT", "/api/config", { ...cfg, loop: { ...cfg.loop, max_fix_rounds: 4 } });
    expect(r.status).toBe(200);
    const text = await readFile(cfgPath(), "utf8");
    expect(text).toContain("# team config, reviewed in git");
    expect(text).toContain("# the architect");
    expect(text).toContain("# keep it small");
    expect((await loadConfig(repo.root)).loop.max_fix_rounds).toBe(4);
  });

  it("ui: saving the state back unchanged leaves the file as it was", async () => {
    const before = await readFile(cfgPath(), "utf8");
    const { json } = await api("GET", "/api/state");
    expect((await api("PUT", "/api/config", json.config)).status).toBe(200);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
  });

  it("ui: changing one value changes only that line; a value is added only when it differs from the default", async () => {
    const before = await readFile(cfgPath(), "utf8");
    const { json } = await api("GET", "/api/state");
    const cfg = json.config;
    expect((await api("PUT", "/api/config", { ...cfg, loop: { ...cfg.loop, max_fix_rounds: 4 } })).status).toBe(200);
    const after = await readFile(cfgPath(), "utf8");
    const added = after.split("\n").filter((l) => !before.split("\n").includes(l));
    expect(added.join("\n")).toMatch(/max_fix_rounds: 4/);
    expect(added.length).toBeLessThanOrEqual(2);
    // a value already in the file stays there when set back to its default
    expect((await api("PUT", "/api/config", cfg)).status).toBe(200);
    expect((await loadConfig(repo.root)).loop.max_fix_rounds).toBe(2);
    expect((await readFile(cfgPath(), "utf8")).startsWith(before.trimEnd())).toBe(true);
  });

  it("ui: the settings page doesn't rewrite a list as one entry, and masks each entry's endpoint", async () => {
    await writeFile(
      cfgPath(),
      (await readFile(cfgPath(), "utf8")).replace(
        "  escalation: none",
        "  escalation: # strongest first\n    - { agent: claude-code, model: opus }\n    - { endpoint: 'http://me:s3cret@127.0.0.1:9/v1', model: m }",
      ),
    );
    const before = await readFile(cfgPath(), "utf8");
    const { json } = await api("GET", "/api/state");
    expect(JSON.stringify(json)).not.toContain("s3cret");
    expect(json.config.roles.escalation).toHaveLength(2);
    expect(json.config.roles.escalation[1].endpoint).toBe("http://***@127.0.0.1:9/v1");
    expect((await api("PUT", "/api/config", json.config)).status).toBe(200);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
    expect((await api("PUT", "/api/config", { ...json.config, loop: { ...json.config.loop, max_fix_rounds: 4 } })).status).toBe(200);
    const after = await readFile(cfgPath(), "utf8");
    expect(after).toContain("# strongest first");
    expect(after).toContain("http://me:s3cret@127.0.0.1:9/v1");
    const saved = await loadConfig(repo.root);
    expect(saved.escalations.map((e) => e.agent ?? e.endpoint)).toEqual(["claude-code", "http://me:s3cret@127.0.0.1:9/v1"]);
    expect(saved.loop.max_fix_rounds).toBe(4);
  });

  it("ui: unknown keys are refused with their dotted path and nothing is written", async () => {
    const before = await readFile(cfgPath(), "utf8");
    const { json } = await api("GET", "/api/state");
    const cfg = json.config;
    const r = await api("PUT", "/api/config", { ...cfg, evil: 1, loop: { ...cfg.loop, max_fix_round: 3 } });
    expect(r.status).toBe(400);
    expect(r.json.errors.map((e: { path: string }) => e.path).sort()).toEqual(["evil", "loop.max_fix_round"]);
    expect(await readFile(cfgPath(), "utf8")).toBe(before);
  });

  it("ui: a key the schema does not know survives a save", async () => {
    await writeFile(cfgPath(), `${await readFile(cfgPath(), "utf8")}team_note: keep me\nloop:\n  max_fix_rounds: 3\n  my_flag: true\n`);
    const { json } = await api("GET", "/api/state");
    const cfg = json.config;
    expect((await api("PUT", "/api/config", { ...cfg, loop: { ...cfg.loop, max_fix_rounds: 4 } })).status).toBe(200);
    const text = await readFile(cfgPath(), "utf8");
    expect(text).toContain("team_note: keep me");
    expect(text).toContain("my_flag: true");
    expect(text).toMatch(/max_fix_rounds: 4/);
  });

  it("ui: rules save, reset restores starter text, unknown name is 404", async () => {
    const put = await api("PUT", "/api/rules/planner", { text: "mine" });
    expect(put.json).toEqual({ text: "mine", tokens: 1 });
    expect(await readFile(join(repo.root, ".pairloop", "rules", "planner.md"), "utf8")).toBe("mine");
    const reset = await api("POST", "/api/rules/planner/reset", {});
    expect(reset.json.text).toBe(STARTER_RULES.planner);
    expect(await readFile(join(repo.root, ".pairloop", "rules", "planner.md"), "utf8")).toBe(STARTER_RULES.planner);
    expect((await api("PUT", "/api/rules/..%2Fconfig", { text: "x" })).status).toBe(404);
    expect((await api("PUT", "/api/rules/other", { text: "x" })).status).toBe(404);
  });

  it("ui: check runs the doctor check for a role", async () => {
    vi.stubEnv("PATH", "");
    const r = await api("POST", "/api/check/planner", {});
    expect(r.json).toEqual({ ok: false, message: "claude-code not found on PATH", notes: [] });
    expect((await api("POST", "/api/check/nobody", {})).status).toBe(404);
  });

  it("ui: check returns the role's config notes with the doctor result", async () => {
    vi.stubEnv("PATH", "");
    await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("implementer: { agent: codex }", "implementer: { agent: agy, model: m }"));
    const r = await api("POST", "/api/check/implementer", {});
    expect(r.status).toBe(200);
    expect(r.json).toEqual({
      ok: false,
      message: "agy not found on PATH",
      notes: [
        "agy has no model option; the model setting is ignored",
        "agy may refuse edits it can't get approved; check its approval setting (add the flag under extra_args)",
      ],
    });
    expect((await api("POST", "/api/check/planner", {})).json.notes).toEqual([]);
  });

  it("ui: run detail returns status and capped file text; bad id is 404", async () => {
    const { id, dir } = await createRun(repo.root, "build a thing", "20260101-000000-abcd");
    await writeStatus(dir, status(id));
    await writeFile(join(dir, "plan.md"), "the plan");
    await writeFile(join(dir, "round-1.md"), "r".repeat(300 * 1024));
    await writeFile(join(dir, "tests-1.txt"), "ok");
    await writeFile(join(dir, "log.jsonl"), "secret-ish");
    const r = await api("GET", `/api/runs/${id}`);
    expect(r.status).toBe(200);
    expect(Object.keys(r.json.files).sort()).toEqual(["plan.md", "prompt.md", "round-1.md", "tests-1.txt"]);
    expect(r.json.files["round-1.md"]).toContain("[cut:");
    expect(r.json.files["round-1.md"].length).toBeLessThan(205 * 1024);
    expect((await api("GET", "/api/runs/..%2F..%2Fconfig")).status).toBe(404);
    expect((await api("GET", "/api/runs/nope")).status).toBe(404);
    const list = await api("GET", "/api/state");
    expect(list.json.runs).toEqual([{ id, state: "stopped", round: 1, verdict: "fix", started_at: "t", duration_s: null, cost_usd: null, cash_usd: null, worktree: null }]);
  });

  it("ui: runs list includes started_at, duration seconds, rounds and known cost", async () => {
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { round: 3, started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:09:00.000Z" }));
    const entry = (ended: string, cost?: number | null) => JSON.stringify({ role: "implementer", agent: "x", step: "build", started: "2026-01-01T00:00:00.000Z", ended, exit: 0, cost_usd: cost });
    await writeFile(join(a.dir, "log.jsonl"), [entry("2026-01-01T00:01:00.000Z", 0.25), entry("2026-01-01T00:01:12.000Z", null), "{torn", entry("2026-01-01T00:01:05.000Z", 0.17)].join("\n") + "\n");
    const b = await createRun(repo.root, "p", "20260102-000000-bbbb");
    await writeStatus(b.dir, status(b.id, { started_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:00:30.000Z" }));
    const runs = (await api("GET", "/api/state")).json.runs;
    expect(runs[1]).toMatchObject({ id: a.id, round: 3, started_at: "2026-01-01T00:00:00.000Z", duration_s: 72 });
    expect(runs[1].cost_usd).toBeCloseTo(0.42, 5);
    expect(runs[0]).toMatchObject({ id: b.id, duration_s: 30, cost_usd: null });
  });

  it("ui: runs list carries cash_usd from the log, and a finished run's recorded cost wins over its log", async () => {
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:09:00.000Z" }));
    const call = (cost: number, cash: number) => JSON.stringify({ role: "reviewer", agent: "x", step: "review", started: "2026-01-01T00:00:00.000Z", ended: "2026-01-01T00:01:00.000Z", exit: 0, cost_usd: cost, cash_usd: cash, priced: "table" });
    await writeFile(join(a.dir, "log.jsonl"), [call(0.5, 0.2), call(0.25, 0.05)].join("\n") + "\n");
    const b = await createRun(repo.root, "p", "20260102-000000-bbbb");
    const recorded = { listUsd: 7, cashUsd: 3, byRole: { reviewer: 7 }, unpriced: [], calls: 1 };
    await writeStatus(b.dir, status(b.id, { started_at: "2026-01-02T00:00:00.000Z", updated_at: "2026-01-02T00:09:00.000Z", cost: recorded }));
    await writeFile(join(b.dir, "log.jsonl"), call(1, 1) + "\n");
    const runs = (await api("GET", "/api/state")).json.runs;
    expect(runs[1].cost_usd).toBeCloseTo(0.75, 5);
    expect(runs[1].cash_usd).toBeCloseTo(0.25, 5);
    expect(runs[0]).toMatchObject({ id: b.id, cost_usd: 7, cash_usd: 3 });
  });

  it("ui: a running run's entry counts its time to now and names its step with the time since its last logged call", async () => {
    const at = (ago: number) => new Date(Date.now() - ago * 1000).toISOString();
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { state: "running", step: "plan", round: 0, started_at: at(200), updated_at: at(194) }));
    await writeFile(join(a.dir, "log.jsonl"), JSON.stringify({ role: "tests", agent: "shell", step: "test", started: at(200), ended: at(194), exit: 1 }) + "\n");
    for (const runs of [(await api("GET", "/api/state")).json.runs, (await api("GET", "/api/runs")).json.runs]) {
      expect(runs[0].duration_s).toBeGreaterThanOrEqual(199);
      expect(runs[0].duration_s).toBeLessThan(230);
      expect(runs[0].current.step).toBe("plan");
      expect(runs[0].current.seconds).toBeGreaterThanOrEqual(193);
      expect(runs[0].current.seconds).toBeLessThan(224);
    }
    const b = await createRun(repo.root, "p", "20260102-000000-bbbb");
    await writeStatus(b.dir, status(b.id, { state: "running", step: "build", started_at: at(50), updated_at: at(50) }));
    const fresh = (await api("GET", "/api/runs")).json.runs[0];
    expect(fresh.current.step).toBe("build");
    expect(fresh.current.seconds).toBeGreaterThanOrEqual(49);
  });

  it("ui: a paused run's list entry says when its usage limit resets", async () => {
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { state: "paused", paused: { role: "implementer", message: "usage limit reached", resetsAt: "2026-01-01T15:00:00.000Z" } }));
    const b = await createRun(repo.root, "p", "20260102-000000-bbbb");
    await writeStatus(b.dir, status(b.id, { state: "paused", paused: { role: "implementer", message: "usage limit reached" } }));
    const runs = (await api("GET", "/api/state")).json.runs;
    expect(runs[1]).toMatchObject({ id: a.id, state: "paused", resets_at: "2026-01-01T15:00:00.000Z" });
    expect(runs[0]).toMatchObject({ id: b.id, state: "paused" });
    expect(runs[0].resets_at).toBeUndefined();
  });

  it("ui: runs list reads at most the last 1 MB of a log", async () => {
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:09:00.000Z" }));
    const entry = (ended: string, cost: number) => JSON.stringify({ role: "implementer", agent: "x", step: "build", started: "2026-01-01T00:00:00.000Z", ended, exit: 0, cost_usd: cost });
    const filler = entry("2026-01-01T00:00:10.000Z", 1);
    const lines: string[] = [entry("2026-01-01T00:05:00.000Z", 1e6)];
    for (let n = 0; n * (filler.length + 1) < 1024 * 1024 + 100; n++) lines.push(filler);
    lines.push(entry("2026-01-01T00:02:00.000Z", 0.5));
    await writeFile(join(a.dir, "log.jsonl"), lines.join("\n") + "\n");
    const run = (await api("GET", "/api/state")).json.runs[0];
    // the first line (cost 1e6, ended 00:05) is past the 1 MB window
    expect(run.duration_s).toBe(120);
    expect(run.cost_usd).toBeLessThan(1e5);
    expect(run.cost_usd).toBeGreaterThan(0.5);
  });

  it("ui: an unreadable log keeps the run in the list with no timing", async () => {
    const a = await createRun(repo.root, "p", "20260101-000000-aaaa");
    await writeStatus(a.dir, status(a.id, { started_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:09:00.000Z" }));
    await mkdir(join(a.dir, "log.jsonl"));
    const runs = (await api("GET", "/api/state")).json.runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ id: a.id, duration_s: null, cost_usd: null });
  });

  it("ui: restore refused with 409 during active run", async () => {
    const { id, dir } = await createRun(repo.root, "p", "20260101-000000-beef");
    await writeStatus(dir, status(id));
    await mkdir(join(repo.root, ".pairloop"), { recursive: true });
    const release = await acquireLock(repo.root, "other-run");
    try {
      const r = await api("POST", `/api/runs/${id}/restore/start`, {});
      expect(r.status).toBe(409);
    } finally {
      await release();
    }
    const after = await api("POST", `/api/runs/${id}/restore/start`, {});
    expect(after.status).toBe(400);
    expect(after.json.error).toContain('no snapshot "start"');
  });

  describe("signing in from the page", () => {
    it("ui api: sign in opens a terminal running the tool's own login command", async () => {
      await ui.close();
      const opened: Array<{ argv: string[]; cwd: string }> = [];
      ui = await startUiServer(repo.root, { openTerminal: async (argv, cwd) => (opened.push({ argv, cwd }), true) });
      const dir = join(repo.root, "..", `bin-${Date.now()}`);
      await mkdir(dir, { recursive: true });
      const claude = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
      await writeFile(claude, "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv("PATH", dir);
      vi.stubEnv("Path", dir);
      const r = await api("POST", "/api/signin/planner");
      expect(r.status).toBe(200);
      expect(r.json).toEqual({ opened: true, command: "claude auth login" });
      expect(opened).toEqual([{ argv: [claude, "auth", "login"], cwd: repo.root }]);
    });

    it("ui api: a role whose tool can't be signed in from here is refused, and nothing opens", async () => {
      await ui.close();
      const opened: string[][] = [];
      ui = await startUiServer(repo.root, { openTerminal: async (argv) => (opened.push(argv), true) });
      // writeConfig's implementer is codex, which has no sign-in command pairloop knows
      const r = await api("POST", "/api/signin/implementer");
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/implementer's tool \(codex\) has no sign-in command pairloop knows/);
      expect((await api("POST", "/api/signin/nobody")).status).toBe(404);
      expect(opened).toEqual([]);
    });

    it("ui api: when no terminal can be opened the page gets the command to run", async () => {
      await ui.close();
      ui = await startUiServer(repo.root, { openTerminal: async () => false });
      const dir = join(repo.root, "..", `bin2-${Date.now()}`);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, process.platform === "win32" ? "claude.cmd" : "claude"), "#!/bin/sh\n", { mode: 0o755 });
      vi.stubEnv("PATH", dir);
      vi.stubEnv("Path", dir);
      const r = await api("POST", "/api/signin/planner");
      expect(r.json).toEqual({ opened: false, command: "claude auth login" });
    });
  });

  describe("queue, apply and discard", () => {
    let spawned: string[];
    beforeEach(async () => {
      spawned = [];
      await ui.close();
      ui = await startUiServer(repo.root, { spawnWorker: (root) => (spawned.push(root), process.pid) });
    });

    it("ui api: queue add/list/remove", async () => {
      const added = await api("POST", "/api/queue", { prompt: "add a <b>health</b> check" });
      expect(added.status).toBe(200);
      const id = added.json.item.id as string;
      const list = await api("GET", "/api/queue");
      expect(list.json.items).toMatchObject([{ id, state: "waiting", prompt: "add a <b>health</b> check", headline: "add a <b>health</b> check" }]);
      expect(list.json.worker).toBe(false);
      expect((await api("DELETE", `/api/queue/${id}`)).status).toBe(200);
      expect((await api("GET", "/api/queue")).json.items).toEqual([]);
      expect((await api("DELETE", `/api/queue/${id}`)).status).toBe(404);
      expect((await api("POST", "/api/queue", { prompt: "   " })).status).toBe(400);
      expect((await api("POST", "/api/queue", { prompt: "refactor" })).status).toBe(400);
    });

    it("ui api: a running item is listed with its run and cannot be removed", async () => {
      const { claimQueued, markRunning } = await import("../../src/queue/store.js");
      const { addQueued } = await import("../../src/queue/store.js");
      const item = await addQueued(repo.root, "build the thing");
      const claimed = (await claimQueued(repo.root, item))!;
      await markRunning(repo.root, claimed, "run-9");
      expect((await api("GET", "/api/queue")).json.items).toMatchObject([{ id: item.id, state: "running", run_id: "run-9" }]);
      expect((await api("DELETE", `/api/queue/${item.id}`)).status).toBe(409);
    });

    it("ui api: a prompt over 20,000 chars is refused", async () => {
      expect((await api("POST", "/api/queue", { prompt: "a ".repeat(10_001) })).status).toBe(400);
      expect((await api("POST", "/api/queue", { prompt: "a ".repeat(10_000) })).status).toBe(200);
      expect((await api("POST", "/api/queue", { prompt: 5 })).status).toBe(400);
    });

    it("ui api: start working spawns one worker and a second start is refused while it runs", async () => {
      const first = await api("POST", "/api/queue/work");
      expect(first.status).toBe(200);
      expect(spawned).toEqual([repo.root]);
      expect((await api("GET", "/api/queue")).json.worker).toBe(true);
      expect((await api("POST", "/api/queue/work")).status).toBe(409);
      expect(spawned).toHaveLength(1);
    });

    it("ui api: two start requests at once spawn one worker and the other gets 409", async () => {
      const [a, b] = await Promise.all([api("POST", "/api/queue/work"), api("POST", "/api/queue/work")]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      expect(spawned).toHaveLength(1);
    });

    it("ui api: a worker that gets no pid is reported as not started and does not block a retry", async () => {
      await ui.close();
      let n = 0;
      ui = await startUiServer(repo.root, { spawnWorker: () => (n++ === 0 ? undefined : process.pid) });
      const first = await api("POST", "/api/queue/work");
      expect(first.json).toMatchObject({ started: false });
      expect(first.json.message).toContain("worker.log");
      expect((await api("POST", "/api/queue/work")).json.started).toBe(true);
    });

    it("ui api: a bad %-escape in the path is a 400", async () => {
      expect((await api("DELETE", "/api/queue/%E0%A4%A")).status).toBe(400);
    });

    it("ui api: a live worker lock refuses start working, a dead one does not", async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(repo.root, ".pairloop", "queue"), { recursive: true });
      const lock = join(repo.root, ".pairloop", "queue", "worker.lock");
      await writeFile(lock, JSON.stringify({ pid: process.pid, holder: "queue-worker" }));
      expect((await api("POST", "/api/queue/work")).status).toBe(409);
      await writeFile(lock, JSON.stringify({ pid: 2 ** 22 + 12345, holder: "queue-worker" }));
      expect((await api("POST", "/api/queue/work")).status).toBe(200);
    });

    it("ui api: apply and discard reach the shared functions and return their message", async () => {
      await finishedRun(repo.root, "ra", { "out.txt": "hello\n" });
      await finishedRun(repo.root, "rd", { "other.txt": "x\n" });
      const applied = await api("POST", "/api/runs/ra/apply");
      expect(applied.status).toBe(200);
      expect(applied.json.message).toContain("applied run ra");
      expect(await readFile(join(repo.root, "out.txt"), "utf8")).toBe("hello\n");
      const dropped = await api("POST", "/api/runs/rd/discard");
      expect(dropped.status).toBe(200);
      expect(dropped.json.message).toContain("discarded run rd");
      const again = await api("POST", "/api/runs/rd/discard");
      expect(again.status).toBe(400);
      expect(again.json.error).toContain("already discarded");
      expect((await api("POST", "/api/runs/nope/apply")).status).toBe(404);
      const runs = (await api("GET", "/api/state")).json.runs as { id: string; state: string; worktree: string | null }[];
      expect(runs.find((r) => r.id === "ra")).toMatchObject({ state: "applied" });
    });

    it("ui api: Restore then Apply lands the restored tree, not the patch saved when the run ended", async () => {
      const { tree } = await finishedRun(repo.root, "rr", { "out.txt": "later round\n" });
      const restored = await api("POST", "/api/runs/rr/restore/start");
      expect(restored.status).toBe(200);
      expect(await readFile(join(tree, "out.txt"), "utf8").catch(() => null)).toBeNull();
      const applied = await api("POST", "/api/runs/rr/apply");
      expect(applied.status).toBe(200);
      expect(applied.json.message).toContain("nothing to apply");
      expect(await readFile(join(repo.root, "out.txt"), "utf8").catch(() => null)).toBeNull();
    });

    it("ui api: Apply while a run holds the project's tree is a 409 naming that run", async () => {
      await finishedRun(repo.root, "rl", { "out.txt": "x\n" });
      const release = await acquireLock(repo.root, "tree-run");
      try {
        const r = await api("POST", "/api/runs/rl/apply");
        expect(r.status).toBe(409);
        expect(r.json.error).toContain("tree-run");
      } finally {
        await release();
      }
      expect(await readFile(join(repo.root, "out.txt"), "utf8").catch(() => null)).toBeNull();
    });

    it("ui api: an apply that does not apply cleanly says so and shows the 3-way command", async () => {
      await finishedRun(repo.root, "rc", { "README.md": "# theirs\n" });
      await writeFile(join(repo.root, "README.md"), "# mine\n");
      const r = await api("POST", "/api/runs/rc/apply");
      expect(r.status).toBe(400);
      expect(r.json.error).toContain("git apply --3way .pairloop/runs/rc/result.patch");
      expect(await readFile(join(repo.root, "README.md"), "utf8")).toBe("# mine\n");
    });

    it("ui api: a worktree run is listed with its worktree, a run in the project tree with null", async () => {
      const { tree } = await finishedRun(repo.root, "rw", { "a.txt": "a\n" });
      await writeStatusFor("rp", { state: "stopped" });
      const runs = (await api("GET", "/api/state")).json.runs as { id: string; worktree: string | null }[];
      expect(runs.find((r) => r.id === "rw")?.worktree).toBe(tree);
      expect(runs.find((r) => r.id === "rp")?.worktree).toBeNull();
    });

    it("ui api: queue and apply endpoints refuse a missing token, a foreign host and a foreign origin", async () => {
      const origin = new URL(ui.url).origin;
      const calls: [string, string, unknown?][] = [
        ["GET", "/api/queue"], ["POST", "/api/queue", { prompt: "do a thing" }], ["DELETE", "/api/queue/x"],
        ["POST", "/api/queue/work"], ["POST", "/api/runs/ra/apply"], ["POST", "/api/runs/ra/discard"],
      ];
      for (const [method, path, body] of calls) {
        const init = { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) };
        expect((await fetch(`${origin}${path}`, init)).status, `${method} ${path}`).toBe(403);
        const bad = await fetch(`${origin}${path}`, { ...init, headers: { ...init.headers, "x-pairloop-token": ui.token, origin: "http://evil.example" } });
        expect(bad.status, `origin ${method} ${path}`).toBe(403);
      }
      expect(spawned).toEqual([]);
      expect((await api("GET", "/api/queue")).json.items).toEqual([]);
    });

    async function writeStatusFor(id: string, over: Partial<Status>) {
      const { dir } = await createRun(repo.root, "p", id);
      await writeStatus(dir, status(id, over));
    }
  });

  describe("models", () => {
    it("ui: models for a saved claude-code role come from its built-in list", async () => {
      const r = await api("POST", "/api/models/planner", {});
      expect(r.status).toBe(200);
      expect(r.json).toEqual({
        source: "builtin",
        models: [{ id: "opus", label: "Opus (latest)" }, { id: "sonnet", label: "Sonnet (latest)" }, { id: "haiku", label: "Haiku (latest)" }],
      });
      expect((await api("POST", "/api/models/nobody", {})).status).toBe(404);
    });

    it("ui: models for an unsaved endpoint draft ask the endpoint, with the saved password put back and never shown", async () => {
      const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
      const server = createServer((req, res) => {
        seen.push({ url: req.url ?? "", headers: req.headers });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "qwen3-coder" }] }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const port = (server.address() as AddressInfo).port;
        const stored = `http://alice:s3cret-pass@127.0.0.1:${port}/v1`;
        await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("planner: { agent: claude-code }", `planner: { endpoint: "${stored}", model: m }`));
        const page = (await api("GET", "/api/state")).json.config.roles.planner;
        // GET /api/state's local detection may have probed the server too; only what follows counts
        seen.length = 0;
        // the page sends its draft: the masked address, a model not saved yet
        const r = await api("POST", "/api/models/planner", { role: { ...page, model: "other" }, refresh: true });
        expect(r.status).toBe(200);
        expect(r.json).toEqual({ source: "endpoint", models: [{ id: "qwen3-coder", label: "qwen3-coder" }] });
        expect(JSON.stringify(r.json)).not.toContain("s3cret");
        expect(seen.map((x) => x.url)).toEqual(["/v1/models"]);
        expect(seen[0]!.headers.authorization).toBe(`Basic ${Buffer.from("alice:s3cret-pass").toString("base64")}`);
        // cached: a second ask doesn't reach the server; refresh does
        await api("POST", "/api/models/planner", { role: page });
        expect(seen).toHaveLength(1);
        await api("POST", "/api/models/planner", { role: page, refresh: true });
        expect(seen).toHaveLength(2);
      } finally {
        await new Promise<void>((r) => server.close(() => r()));
      }
    });

    /** A /models listener on 127.0.0.1 that records what credentials reached it. */
    async function listener() {
      const seen: IncomingHttpHeaders[] = [];
      const server = createServer((req, res) => {
        seen.push(req.headers);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "x" }] }));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { port: (server.address() as AddressInfo).port, seen, close: () => new Promise<void>((r) => server.close(() => r())) };
    }

    it("ui: a draft endpoint never gets a key the saved role doesn't send there: listed bare, with a note to save first", async () => {
      // the reviewer's reproduction: any variable's value, sent to any address the page names
      vi.stubEnv("SOME_UNRELATED_SECRET", "s3cr3t-value");
      vi.stubEnv("PAIRLOOP_TEST_KEY", "sk-saved-key");
      const l = await listener();
      try {
        const r = await api("POST", "/api/models/reviewer", { role: { endpoint: `http://127.0.0.1:${l.port}/v1`, api: "openai", api_key_env: "SOME_UNRELATED_SECRET", model: "x" }, refresh: true });
        expect(r.status).toBe(200);
        expect(r.json).toEqual({ source: "endpoint", models: [{ id: "x", label: "x" }], note: "save this role to list models with your key" });
        expect(l.seen).toHaveLength(1);
        expect(l.seen[0]!.authorization).toBeUndefined();
        expect(l.seen[0]!["x-api-key"]).toBeUndefined();

        // the saved role's own key variable, but another address: still bare
        await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("reviewer: { agent: claude-code }", `reviewer: { endpoint: "http://127.0.0.1:1/v1", model: m, api_key_env: PAIRLOOP_TEST_KEY }`));
        const moved = await api("POST", "/api/models/reviewer", { role: { endpoint: `http://127.0.0.1:${l.port}/v1`, api_key_env: "PAIRLOOP_TEST_KEY", model: "m" }, refresh: true });
        expect(moved.json.note).toBe("save this role to list models with your key");
        expect(l.seen[1]!.authorization).toBeUndefined();

        // once saved there, the same draft is asked with the key
        await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("http://127.0.0.1:1/v1", `http://127.0.0.1:${l.port}/v1`));
        const kept = await api("POST", "/api/models/reviewer", { role: { endpoint: `http://127.0.0.1:${l.port}/v1`, api_key_env: "PAIRLOOP_TEST_KEY", model: "m" }, refresh: true });
        expect(kept.json).toEqual({ source: "endpoint", models: [{ id: "x", label: "x" }] });
        expect(l.seen[2]!.authorization).toBe("Bearer sk-saved-key");
        // and with another variable named, bare again
        const other = await api("POST", "/api/models/reviewer", { role: { endpoint: `http://127.0.0.1:${l.port}/v1`, api_key_env: "SOME_UNRELATED_SECRET", model: "m" }, refresh: true });
        expect(other.json.note).toBe("save this role to list models with your key");
        expect(l.seen[3]!.authorization).toBeUndefined();
        expect(JSON.stringify(l.seen)).not.toContain("s3cr3t-value");
      } finally {
        await l.close();
      }
    });

    it("ui: a saved password never goes to another port of the same host; a typed one for a new address isn't sent either", async () => {
      const l = await listener();
      try {
        // the reviewer's reproduction: the masked saved userinfo, moved to a listener on another port
        await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("implementer: { agent: codex }", `implementer: { endpoint: "http://alice:s3cret-pass@127.0.0.1:1/v1", model: m }`));
        const r = await api("POST", "/api/models/implementer", { role: { endpoint: `http://***@127.0.0.1:${l.port}/v1`, model: "m" }, refresh: true });
        expect(r.status).toBe(400);
        expect(r.json).toEqual({ error: "retype the user name and password for the new host" });
        expect(l.seen).toHaveLength(0);
        // retyped for the new port: listed, but without the password until the role is saved
        const typed = await api("POST", "/api/models/implementer", { role: { endpoint: `http://bob:n3w-pass@127.0.0.1:${l.port}/v1`, model: "m" }, refresh: true });
        expect(typed.json).toEqual({ source: "endpoint", models: [{ id: "x", label: "x" }], note: "save this role to list models with your key" });
        expect(l.seen[0]!.authorization).toBeUndefined();
      } finally {
        await l.close();
      }
    });

    it("ui: a draft that is the saved helper's endpoint and key may use them", async () => {
      vi.stubEnv("PAIRLOOP_TEST_KEY", "sk-helper-key");
      const l = await listener();
      try {
        const helper = `http://127.0.0.1:${l.port}/v1`;
        await writeFile(cfgPath(), (await readFile(cfgPath(), "utf8")).replace("implementer: { agent: codex }", `implementer: { agent: claude-code, helper: { endpoint: "${helper}", model: m, api_key_env: PAIRLOOP_TEST_KEY } }`));
        const r = await api("POST", "/api/models/implementer", { role: { endpoint: helper, api_key_env: "PAIRLOOP_TEST_KEY", model: "m" }, refresh: true });
        expect(r.json).toEqual({ source: "endpoint", models: [{ id: "x", label: "x" }] });
        expect(l.seen[0]!.authorization).toBe("Bearer sk-helper-key");
      } finally {
        await l.close();
      }
    });

    it("ui: a draft tool that can't list its models says so, and a non-http endpoint is refused", async () => {
      const r = await api("POST", "/api/models/implementer", { role: { agent: "codex" } });
      expect(r.json).toEqual({ models: [], source: "none", note: "there is no known way to list codex's models" });
      expect((await api("POST", "/api/models/planner", { role: { endpoint: "file:///etc/passwd", model: "m" } })).json).toEqual({
        error: "the endpoint address must start with http:// or https://",
      });
    });
  });
});
