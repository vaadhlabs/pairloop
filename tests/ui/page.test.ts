import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startUiServer } from "../../src/ui/server.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let ui: Awaited<ReturnType<typeof startUiServer>>;
beforeEach(async () => {
  repo = await makeRepo();
  ui = await startUiServer(repo.root);
});
afterEach(async () => {
  await ui.close();
  await repo.cleanup();
});

const get = (path: string) => fetch(new URL(path, ui.url).href.replace(/\?.*$/, "") + `?t=${ui.token}`);
const source = (name: string) => readFile(fileURLToPath(new URL(`../../ui/${name}`, import.meta.url)), "utf8");

describe("page", () => {
  it("page: served with token", async () => {
    const r = await get("/");
    expect(r.status).toBe(200);
    const html = await r.text();
    expect(html).toContain(`src="/app.js?t=${ui.token}"`);
    expect(html).not.toContain("__PAIRLOOP_TOKEN__");
    expect(html).not.toContain("__PAIRLOOP_NAME__");
    expect(html).not.toContain("<script>"); // the CSP forbids inline script
    const js = await get("/app.js");
    expect(js.status).toBe(200);
    expect(await js.text()).toContain("x-pairloop-token");
  });

  it("page: contains no external URLs", async () => {
    const html = await (await get("/")).text();
    for (const m of html.matchAll(/\b(?:src|href|action)\s*=\s*["']([^"']*)["']/gi)) {
      expect(m[1], m[0]).not.toMatch(/^(?:[a-z][a-z0-9+.-]*:)?\/\//i);
    }
    const js = await source("app.js");
    expect(js).not.toMatch(/https?:\/\//);
    expect(html).not.toMatch(/url\(\s*["']?https?:/i);
  });

  it("page: inserts run file text with textContent only", async () => {
    const js = await source("app.js");
    expect(js).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function/);
    expect(js).toMatch(/textContent/);
    expect(js.split("\n").length).toBeLessThan(950);
  });

  it("page: every control reads and writes through the API the server has", async () => {
    const js = await source("app.js");
    for (const call of ["/api/state", "/api/config", "/api/rules/", "/reset", "/api/check/", "/api/detect", "/api/runs/", "/restore/", "/api/queue", "/api/queue/work", "/apply", "/discard"]) {
      expect(js, call).toContain(call);
    }
    const html = await source("index.html");
    expect(html).toContain("prefers-color-scheme: dark");
    expect(html).toContain("focus-visible");
    expect(html).toContain('name="viewport"');
  });

  it("page: a run opens as titled text sections, prompt and plan first", async () => {
    const { runSections } = await import("../../ui/app.js");
    const sections = runSections({ "tests-1.txt": "ok", "round-2.md": "r2", "plan.md": "P", "round-1.md": "r1", "prompt.md": "Q" });
    expect(sections).toEqual([
      { title: "prompt.md", text: "Q" },
      { title: "plan.md", text: "P" },
      { title: "round-1.md", text: "r1" },
      { title: "round-2.md", text: "r2" },
      { title: "tests-1.txt", text: "ok" },
    ]);
  });

  it("page: runs table shows the four columns", async () => {
    const { runRow, formatDuration, formatCost } = await import("../../ui/app.js");
    const row = runRow({ id: "r1", state: "accepted", round: 2, verdict: "pass", started_at: "2026-01-01T00:00:00.000Z", duration_s: 72, cost_usd: 0.4199 });
    expect(row).toEqual({
      id: "r1",
      state: "accepted",
      verdict: "pass",
      started: new Date("2026-01-01T00:00:00.000Z").toLocaleString(),
      duration: "1m 12s",
      rounds: "2",
      cost: "$0.42",
    });
    expect(runRow({ id: "r2", state: "stopped", round: 1, verdict: null, started_at: "nonsense", duration_s: null, cost_usd: null })).toMatchObject({ verdict: "—", started: "—", duration: "—", cost: "—" });
    // a paused run says when its limit resets, in the viewer's local time
    const resets = "2026-01-01T15:00:00.000Z";
    expect(runRow({ id: "r3", state: "paused", round: 1, verdict: null, started_at: "nonsense", duration_s: null, cost_usd: null, resets_at: resets }).state).toBe(`paused until ${new Date(resets).toLocaleString()}`);
    expect(runRow({ id: "r4", state: "paused", round: 1, verdict: null, started_at: "nonsense", duration_s: null, cost_usd: null }).state).toBe("paused");
    expect(runRow({ id: "r5", state: "running", round: 0, verdict: null, started_at: "nonsense", duration_s: 190, cost_usd: null, current: { step: "plan", seconds: 184 } }).state).toBe("running: planning, 3m 4s");
    expect(runRow({ id: "r6", state: "running", round: 1, verdict: null, started_at: "nonsense", duration_s: 9, cost_usd: null, current: { step: "final_review", seconds: 9 } }).state).toBe("running: final review, 9s");
    expect(runRow({ id: "r7", state: "running", round: 1, verdict: null, started_at: "nonsense", duration_s: null, cost_usd: null }).state).toBe("running");
    expect([5, 60, 3600, 3725].map(formatDuration)).toEqual(["5s", "1m 0s", "1h 0m 0s", "1h 2m 5s"]);
    expect([0, 0.004, 0.42, 12].map(formatCost)).toEqual(["$0.00", "$0.0040", "$0.42", "$12.00"]);
  });

  it("page: the runs table scrolls inside its own box, not the page", async () => {
    const html = await source("index.html");
    expect(html).toMatch(/@media \(max-width: 760px\)[\s\S]*\.app \{[^}]*grid-template-columns: minmax\(0, 1fr\)/);
    expect(html).toMatch(/main \{[^}]*min-width: 0/);
    expect(html).toMatch(/\.table-wrap \{[^}]*overflow-x: auto/);
  });

  it("page: custom commands have separate read-only and edit fields, and a stopped server is said plainly", async () => {
    const js = await source("app.js");
    expect(js).toContain("Command (read-only)");
    expect(js).toContain("Command (edits files)");
    expect(js).not.toMatch(/read_only: argv, edit: argv/);
    expect(js).toContain("has stopped");
    expect(js).toContain("flat(Infinity)");
    expect(js).not.toMatch(/role: "tab"/);
  });

  it("page: round snapshots restore by round number, others by label, and the confirm says the tree is kept", async () => {
    const { snapshotButtons } = await import("../../ui/app.js");
    const b = snapshotButtons("r1", {
      snapshots: { start: "x", build: "x", "fix-1": "x", "before-restore": "x" },
      rounds: [{ round: 1, label: "build" }, { round: 2, label: "fix-1" }],
    });
    expect(b.map((x: { label: string; text: string }) => [x.label, x.text])).toEqual([
      ["start", "Restore start"],
      ["build", "Restore round 1"],
      ["fix-1", "Restore round 2"],
      ["before-restore", "Restore before-restore"],
    ]);
    expect(b[1].confirm).toBe("Put the working tree back to round 1 of r1? The current tree is kept as a before-restore snapshot.");
  });

  it("page: the Model dropdown says it is loading, then lists label (id), keeps an unknown current id, and ends with Other…", async () => {
    const { modelChoices } = await import("../../ui/app.js");
    const shown = (c: { options: { text: string; selected?: boolean }[] }) => c.options.map((o) => (o.selected ? `[${o.text}]` : o.text));
    expect(modelChoices("opus", undefined, false)).toMatchObject({ loading: true, box: false, options: [{ value: "", text: "Loading models…", selected: true }] });
    expect(modelChoices("opus", { loading: true }, false).loading).toBe(true);
    const list = { source: "builtin", models: [{ id: "opus", label: "Opus (latest)" }, { id: "sonnet", label: "Sonnet (latest)" }, { id: "qwen", label: "qwen" }] };
    // a command agent: the tool's default first, which means no model: key
    expect(shown(modelChoices(undefined, { list }, false))).toEqual(["[Tool's default]", "Opus (latest) (opus)", "Sonnet (latest) (sonnet)", "qwen", "Other…"]);
    expect(modelChoices(undefined, { list }, false).options[0].value).toBe("");
    expect(shown(modelChoices("sonnet", { list }, false))).toEqual(["Tool's default", "Opus (latest) (opus)", "[Sonnet (latest) (sonnet)]", "qwen", "Other…"]);
    // an endpoint must have a model, so it asks for one
    expect(shown(modelChoices(undefined, { list }, true))[0]).toBe("[Choose a model]");
    // a current id the list lacks stays selected and says so
    const odd = modelChoices("my-finetune", { list }, false);
    expect(shown(odd)).toEqual(["Tool's default", "Opus (latest) (opus)", "Sonnet (latest) (sonnet)", "qwen", "[my-finetune (not in the list)]", "Other…"]);
    expect(odd).toMatchObject({ box: false, note: null });
    // Other… opens the box
    expect(modelChoices("opus", { list, other: true }, false)).toMatchObject({ box: true });
    expect(shown(modelChoices("opus", { list, other: true }, false)).at(-1)).toBe("[Other…]");
  });

  it("page: a list that couldn't be had keeps the text box and says why in plain words", async () => {
    const { modelChoices } = await import("../../ui/app.js");
    const note = "couldn't list cursor-agent's models: it didn't answer within 20 s";
    const c = modelChoices("gpt-5", { list: { models: [], source: "none", note } }, false);
    expect(c).toMatchObject({ loading: false, box: true, note });
    expect(c.options.map((o: { text: string }) => o.text)).toEqual(["Tool's default", "gpt-5 (not in the list)", "Other…"]);
    const js = await readFile(fileURLToPath(new URL("../../ui/app.js", import.meta.url)), "utf8");
    expect(js).toContain("/api/models/");
    expect(js).toContain('text: "Refresh"');
  });

  it("page: a list asked without the role's key still shows, with the note that says to save first", async () => {
    const { modelChoices } = await import("../../ui/app.js");
    const note = "save this role to list models with your key";
    const c = modelChoices(undefined, { list: { models: [{ id: "m1", label: "m1" }], source: "endpoint", note } }, true);
    expect(c).toMatchObject({ loading: false, box: false, note });
    expect(c.options.map((o: { text: string }) => o.text)).toEqual(["Choose a model", "m1", "Other…"]);
  });

  it("page: a check that could not verify everything shows an amber Check chip, and notes are listed", async () => {
    const { chipState } = await import("../../ui/app.js");
    expect(chipState(null)).toEqual({ cls: "", text: "Not checked", detail: null, notes: [] });
    expect(chipState({ ok: false, pending: true, message: "" })).toMatchObject({ cls: "", text: "Checking" });
    expect(chipState({ ok: true, message: "claude-code found; signed in", notes: [] })).toEqual({ cls: "ok", text: "Ready", detail: "claude-code found; signed in", notes: [] });
    expect(chipState({ ok: true, warn: true, message: "agy found; could not check sign-in", notes: ["agy has no model option"] })).toEqual({
      cls: "warn", text: "Check", detail: "agy found; could not check sign-in", notes: ["agy has no model option"],
    });
    expect(chipState({ ok: false, message: "agy not found on PATH" })).toEqual({ cls: "bad", text: "agy not found on PATH", detail: null, notes: [] });
    expect(chipState({ ok: true, message: "not used" })).toMatchObject({ cls: "ok", text: "Not used", detail: null });
    const html = await source("index.html");
    expect(html).toMatch(/\.chip\.warn \{[^}]*var\(--warn\)/);
    expect(html).toMatch(/prefers-color-scheme: dark[\s\S]*--warn:/);
  });

  it("ui page: queue section renders items with their state", async () => {
    const { queueRow, queueSummary } = await import("../../ui/app.js");
    const waiting = queueRow({ id: "q1", state: "waiting", prompt: "add <img src=x onerror=1>\nmore", headline: "add <img src=x onerror=1>", added_at: "2026-12-11T10:00:00.000Z" });
    expect(waiting).toMatchObject({ id: "q1", state: "waiting", text: "add <img src=x onerror=1>", canRemove: true, run: "" });
    const running = queueRow({ id: "q2", state: "running", prompt: "p", headline: "p", added_at: "t", run_id: "r9" });
    expect(running).toMatchObject({ state: "running", canRemove: false, run: "r9" });
    expect(queueSummary({ items: [], worker: false })).toBe("Nothing is waiting.");
    expect(queueSummary({ items: [{ state: "waiting" }, { state: "waiting" }, { state: "running" }], worker: true })).toBe("2 waiting, 1 running. A worker is running.");
    expect(queueSummary({ items: [{ state: "waiting" }], worker: false })).toBe("1 waiting, 0 running. No worker is running.");
  });

  it("ui page: Apply and Discard show only for a finished worktree run", async () => {
    const { runActions } = await import("../../ui/app.js");
    for (const state of ["accepted", "stopped", "interrupted", "error"]) expect(runActions({ state, worktree: "/w" }), state).toEqual(["Apply", "Discard"]);
    for (const state of ["running", "applied", "discarded"]) expect(runActions({ state, worktree: "/w" }), state).toEqual([]);
    expect(runActions({ state: "accepted", worktree: null })).toEqual([]);
  });

  it("ui page: Apply and Discard live in the run detail, not in the runs table; queue rows lead with the prompt", async () => {
    const js = await source("app.js");
    const table = js.slice(js.indexOf("function runsSection"), js.indexOf("async function openRunById"));
    expect(table).not.toContain("settleButtons");
    const detail = js.slice(js.indexOf("function runDetail"));
    expect(detail).toContain("settleButtons");
    const row = js.slice(js.indexOf("const x = queueRow(item);"));
    expect(row.indexOf("x.text")).toBeLessThan(row.indexOf("x.state"));
    expect(row.indexOf("Remove")).toBeLessThan(row.indexOf("x.id"));
  });

  it("ui page: the loop section has the four worktree and parallel settings, and the queue box has its own styles", async () => {
    const js = await source("app.js");
    for (const path of ["worktree.default", "worktree.setup", "worktree.link", "parallel.max"]) expect(js, path).toContain(path);
    const html = await source("index.html");
    expect(html).toMatch(/\.queue-item/);
    expect(html).toMatch(/\.wt \{/);
  });
});
