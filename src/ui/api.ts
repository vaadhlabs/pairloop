import { mkdir, open, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { checkRole, roleNotes } from "../commands/doctor.js";
import { applyRun } from "../commands/apply.js";
import { discardRun } from "../commands/discard.js";
import { oneWordProblem } from "../commands/run.js";
import { restoreRun } from "../commands/restore.js";
import { ConfigError, loadConfig, loadWorkspaceConfig, memberTests, saveConfig, saveWorkspaceConfig, type Config, type RoleName } from "../config/load.js";
import { ROLES, roleChecks, roleConfig, type RoleConfig } from "../config/schema.js";
import { DIR } from "../constants.js";
import { detectAgents, detectEndpoints, findOnPath, hideUserinfo, splitUserinfo } from "../detect/detect.js";
import { PRESETS } from "../agents/presets.js";
import { listModels, type ModelRole } from "../agents/models.js";
import { openTerminal, type TerminalOpener } from "./terminal.js";
import { RULE_NAMES, STARTER_RULES } from "../rules/templates.js";
import { LevelRefused, readLevel, workspaceLevels, writeLevelRule, type Level } from "../rules/levels.js";
import { addQueued, headline, listQueued, queueLabel, removeQueued } from "../queue/store.js";
import { recordedCost, summarizeCost, type RunCost } from "../cost/summary.js";
import { LockError, lockHeld, readStatus, RUN_ID, type LogEntry, type Status } from "../run/store.js";
import { currentBranch, diffStatSince, hasRef, isClean } from "../git/git.js";
import { writeAtomic } from "../util/fs.js";
import type { Workspace } from "../workspace/file.js";
import { runTreeAlive } from "../worktree/tree.js";
import { pidAlive, spawnWorker, workerLockPath, type WorkerSpawner } from "./worker.js";

export type ApiResult = { status: number; body: unknown };

/**
 * What the server hands the API besides the project: how to start a queue worker (replaced in tests), the one it
 * started, and the workspace when the page was opened with `--workspace` (the project is then its folder).
 */
export type ApiDeps = { spawnWorker: WorkerSpawner; openTerminal: TerminalOpener; started: { pid: number | null }; starting: boolean; workspace?: Workspace };
export const apiDeps = (spawner: WorkerSpawner = spawnWorker, opener: TerminalOpener = openTerminal, workspace?: Workspace): ApiDeps => ({
  spawnWorker: spawner,
  openTerminal: opener,
  started: { pid: null },
  starting: false,
  ...(workspace ? { workspace } : {}),
});

/** The folder holding config, runs and queue: the project's `.pairloop`, or the workspace's state folder. */
const stateDir = (root: string, deps: ApiDeps) => deps.workspace?.stateDir ?? join(root, DIR);
const loadPlaceConfig = (root: string, deps: ApiDeps) => (deps.workspace ? loadWorkspaceConfig(deps.workspace) : loadConfig(root));

const PROMPT_MAX = 20_000;

const FILE_CAP = 200 * 1024;
const RUN_LIST = 30;

const ok = (body: unknown): ApiResult => ({ status: 200, body });
const fail = (status: number, error: string): ApiResult => ({ status, body: { error } });
const isRule = (n: string): n is (typeof RULE_NAMES)[number] => (RULE_NAMES as readonly string[]).includes(n);
const isRole = (n: string): n is RoleName => (ROLES as string[]).includes(n);
const tokens = (text: string) => Math.ceil(text.length / 4);

/** What the page says when a draft's key or password was left off its model listing. */
export const SAVE_TO_LIST = "save this role to list models with your key";

/**
 * Whether a draft endpoint may be asked with the saved role's credentials: only when its address has the same scheme,
 * host and port as the saved role's endpoint (or its helper's) and it names the same key variable. Otherwise a page
 * could send any variable's value, or the stored password, to an address of its choosing.
 */
function savedCredentials(saved: RoleConfig | "none" | undefined, endpoint: string, keyEnv: string | undefined): boolean {
  if (!saved || saved === "none") return false;
  return [saved, saved.helper].some((h) => !!h?.endpoint && sameOrigin(h.endpoint, endpoint) && (h.api_key_env ?? "") === (keyEnv ?? ""));
}

/**
 * The models a role can pick from, for the page's Model dropdown. The role is the page's draft (`role` in the body),
 * which may not be saved yet; a masked `user:***@` address is put back from the saved config first, as a save does.
 * A draft endpoint is asked with a key or password only when its address and key variable are the saved role's;
 * otherwise it is asked without them and the answer says to save the role first. Without a draft the saved role is
 * used. `refresh: true` skips the cache.
 */
async function roleModels(root: string, role: RoleName, body: unknown, deps: ApiDeps): Promise<ApiResult> {
  const b = objectBody(body);
  let saved: Config | null = null;
  try {
    saved = await loadPlaceConfig(root, deps);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
  }
  let rc: unknown = b.role ?? (saved ? roleConfig(saved, role) : undefined);
  if (b.role !== undefined) {
    const un = await unmaskEndpoints(root, { roles: { [role]: b.role } }, deps);
    if (un.errors.length) return fail(400, un.errors[0]!.message);
    rc = objectBody(objectBody(un.body).roles)[role];
  }
  if (rc === "none" || rc === undefined) return ok({ models: [], source: "none", note: `${role} isn't used` });
  const r = objectBody(rc);
  const str = (k: string) => (typeof r[k] === "string" && r[k] ? (r[k] as string) : undefined);
  const endpoint = str("endpoint");
  if (endpoint && !/^https?:\/\//i.test(endpoint)) return fail(400, "the endpoint address must start with http:// or https://");
  const keyEnv = str("api_key_env");
  // a tool's listing carries no credentials of ours; only a draft endpoint can be pointed somewhere new
  const bare = !str("agent") && !!endpoint && b.role !== undefined && !savedCredentials(saved ? roleConfig(saved, role) : undefined, endpoint, keyEnv);
  const parts = endpoint ? splitUserinfo(endpoint) : null;
  const withheld = bare && (!!keyEnv || !!parts?.basic);
  const draft: ModelRole = {
    ...(str("agent") ? { agent: str("agent") } : {}),
    ...(endpoint ? { endpoint: bare ? parts!.clean : endpoint } : {}),
    ...(r.api === "anthropic" || r.api === "openai" ? { api: r.api } : {}),
    ...(keyEnv && !bare ? { api_key_env: keyEnv } : {}),
  };
  const list = await listModels(draft, { refresh: b.refresh === true, custom: Object.keys(saved?.agents ?? {}) });
  if (!withheld) return ok(list);
  return ok({ ...list, note: list.note ? `${list.note}; ${SAVE_TO_LIST}` : SAVE_TO_LIST });
}

/** Opens a terminal running the role's tool's own sign-in command; the user finishes it there. */
async function signIn(root: string, role: RoleName, deps: ApiDeps): Promise<ApiResult> {
  const rc = roleConfig(await loadPlaceConfig(root, deps), role);
  const name = rc === "none" ? undefined : rc.agent;
  const preset = name ? PRESETS[name] : undefined;
  if (!name || !preset?.signIn) return fail(400, `${role}'s tool${name ? ` (${name})` : ""} has no sign-in command pairloop knows; sign in to it the way its docs say`);
  const bin = await findOnPath(preset.bin);
  if (!bin) return fail(400, `${preset.bin} isn't on PATH, so it can't be signed in from here`);
  const command = [preset.bin, ...preset.signIn.login].join(" ");
  const opened = await deps.openTerminal([bin, ...preset.signIn.login], root).catch(() => false);
  return ok({ opened, command });
}

async function readRule(root: string, name: string): Promise<{ text: string; tokens: number }> {
  let text = "";
  try {
    text = await readFile(join(root, DIR, "rules", `${name}.md`), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  return { text, tokens: tokens(text) };
}

async function writeRule(root: string, name: string, text: string): Promise<void> {
  const dir = join(root, DIR, "rules");
  await mkdir(dir, { recursive: true });
  await writeAtomic(join(dir, `${name}.md`), text);
}

/** The level a rules request names: none outside a workspace, one of the workspace's levels in it. */
function levelOf(body: unknown, deps: ApiDeps): Level | null | "unknown" {
  const id = objectBody(body).level;
  if (!deps.workspace) return id === undefined ? null : "unknown";
  return workspaceLevels(deps.workspace).find((l) => l.id === id) ?? "unknown";
}

/** Saves a rules file at the request's level (the project's own outside a workspace). */
async function putRule(root: string, name: string, text: string, body: unknown, deps: ApiDeps): Promise<ApiResult> {
  const level = levelOf(body, deps);
  if (level === "unknown") return fail(404, `no rules level named ${String(objectBody(body).level)}`);
  if (level === null) await writeRule(root, name, text);
  else await writeLevelRule(level, name, text);
  return ok({ text, tokens: tokens(text) });
}

/** Reads at most FILE_CAP bytes; says so when the file was longer. Undefined when the file is missing. */
async function readCapped(path: string): Promise<string | undefined> {
  let fh;
  try {
    fh = await open(path, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    const size = (await fh.stat()).size;
    const buf = Buffer.alloc(Math.min(size, FILE_CAP));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytesRead).toString("utf8");
    return size > FILE_CAP ? `${text}\n\n[cut: the file is ${size} bytes; showing the first ${FILE_CAP}]` : text;
  } finally {
    await fh.close();
  }
}

type RunSummary = {
  id: string;
  state: string;
  round: number;
  verdict: string | null;
  started_at: string;
  duration_s: number | null;
  /** List price of the run's calls; cash_usd is what they cost in cash. */
  cost_usd: number | null;
  cash_usd: number | null;
  /** The run's worktree path, or null for a run in the project's own tree. */
  worktree: string | null;
  /** A workspace run's member names, in folder order; a single-repo run has none. */
  members?: string[];
  /** A paused run: when its tool said the usage limit resets (ISO), when it said. */
  resets_at?: string;
  /** A running run: the step it is on and how many seconds that step has been going. */
  current?: { step: string; seconds: number };
};

const LOG_TAIL = 1024 * 1024;

/** The last 1 MB of a log as text; when that starts mid-file, the first (partial) line is dropped. */
async function readLogTail(file: string): Promise<string> {
  const fh = await open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - LOG_TAIL);
    const buf = Buffer.alloc(size - start);
    let got = 0;
    while (got < buf.length) {
      const { bytesRead } = await fh.read(buf, got, buf.length - got, start + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    const text = buf.subarray(0, got).toString("utf8");
    return start > 0 ? text.slice(text.indexOf("\n") + 1 || text.length) : text;
  } finally {
    await fh.close();
  }
}

/**
 * Seconds from the run's start to its last finished step (or its last update when nothing was logged); for a
 * running run, to now, with the seconds since its last finished step (when the step in progress began). Cost is
 * the one the run recorded when it ended, else what its log adds up to.
 */
async function runTiming(dir: string, startedAt: string, updatedAt: string, recorded?: RunCost, runningAt?: number): Promise<{ duration_s: number | null; cost_usd: number | null; cash_usd: number | null; step_s?: number }> {
  let lastEnd: number | null = null;
  const entries: LogEntry[] = [];
  let text = "";
  try {
    text = await readLogTail(join(dir, "log.jsonl"));
  } catch (e) {
    // a log that can't be read leaves the run listed with no timing; a missing one just has nothing logged yet
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { duration_s: null, cost_usd: null, cash_usd: null };
  }
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as LogEntry;
      entries.push(e);
      const t = typeof e.ended === "string" ? Date.parse(e.ended) : NaN;
      if (!Number.isNaN(t) && (lastEnd === null || t > lastEnd)) lastEnd = t;
    } catch {
      /* a torn log line counts for nothing */
    }
  }
  const start = Date.parse(startedAt);
  const c = recorded ?? summarizeCost(entries);
  const secs = (from: number, to: number) => (Number.isNaN(from) || Number.isNaN(to) ? null : Math.max(0, Math.round((to - from) / 1000)));
  if (runningAt !== undefined) {
    const stepS = secs(lastEnd ?? start, runningAt);
    return { duration_s: secs(start, runningAt), cost_usd: c.listUsd, cash_usd: c.cashUsd, ...(stepS === null ? {} : { step_s: stepS }) };
  }
  return { duration_s: secs(start, lastEnd ?? Date.parse(updatedAt)), cost_usd: c.listUsd, cash_usd: c.cashUsd };
}

async function runList(state: string, now: () => number = Date.now): Promise<RunSummary[]> {
  let names: string[];
  try {
    names = await readdir(join(state, "runs"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
  const out: RunSummary[] = [];
  for (const id of names.filter((n) => RUN_ID.test(n)).sort().reverse().slice(0, RUN_LIST)) {
    try {
      const dir = join(state, "runs", id);
      const s = await readStatus(dir);
      const running = s.state === "running";
      const { step_s, ...timing } = await runTiming(dir, s.started_at, s.updated_at, recordedCost(s), running ? now() : undefined);
      out.push({
        id, state: s.state, round: s.round, verdict: s.verdicts.at(-1) ?? null, started_at: s.started_at, worktree: s.worktree ?? null,
        ...(s.members ? { members: s.members.map((m) => m.name) } : {}), ...timing,
        ...(running && step_s !== undefined ? { current: { step: s.step, seconds: step_s } } : {}),
        ...(s.state === "paused" && s.paused?.resetsAt ? { resets_at: s.paused.resetsAt } : {}),
      });
    } catch {
      /* a run directory without a readable status is not listed */
    }
  }
  return out;
}

/**
 * Same scheme, host and port (the path may differ), judged on the addresses with their userinfo hidden: a stored
 * password only ever goes back to the server it was typed for, never to another port on the same machine.
 */
function sameOrigin(stored: string, edited: string): boolean {
  try {
    const a = new URL(hideUserinfo(stored).replace("***@", ""));
    const b = new URL(hideUserinfo(edited).replace("***@", ""));
    return a.protocol === b.protocol && a.hostname === b.hostname && a.port === b.port;
  } catch {
    return false;
  }
}

const MASKED = /^([a-z][a-z0-9+.-]*:\/\/)\*\*\*@/i;
const USERINFO_OF = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@/i;

/** Every endpoint field a role carries: its own, and its helper's. A new endpoint-shaped field goes here so masking and re-attaching cover it. */
const ENDPOINT_SLOTS: { path: (role: string) => string; pick: (rc: Record<string, unknown>) => Record<string, unknown> | undefined; put: (rc: Record<string, unknown>, v: Record<string, unknown>) => Record<string, unknown> }[] = [
  { path: (r) => `roles.${r}.endpoint`, pick: (rc) => rc, put: (_rc, v) => v },
  {
    path: (r) => `roles.${r}.helper.endpoint`,
    pick: (rc) => (typeof rc.helper === "object" && rc.helper !== null ? (rc.helper as Record<string, unknown>) : undefined),
    put: (rc, v) => ({ ...rc, helper: v }),
  },
];

/** One role (or escalation list entry) as the page sees it: each endpoint's `user:pass@` shows as `***@`. */
function maskRole(rc: Record<string, unknown>): Record<string, unknown> {
  for (const slot of ENDPOINT_SLOTS) {
    const holder = slot.pick(rc);
    if (holder && typeof holder.endpoint === "string") rc = slot.put(rc, { ...holder, endpoint: hideUserinfo(holder.endpoint) });
  }
  return rc;
}

/**
 * The config as the page sees it: an endpoint's `user:pass@` shows as `***@`, so a password never reaches the browser.
 * An escalation list stays a list, each entry masked; `escalations`, the run's own copy of it, is left out.
 */
export function pageConfig(config: Config): Config {
  const roles: Record<string, unknown> = { ...config.roles };
  for (const role of ROLES) {
    const rc = roles[role] as Record<string, unknown> | Record<string, unknown>[] | "none";
    if (rc === "none") continue;
    roles[role] = Array.isArray(rc) ? rc.map(maskRole) : maskRole(rc);
  }
  const { escalations: _run, ...rest } = config;
  return { ...rest, roles } as unknown as Config;
}

/**
 * One role from the page with each endpoint the user left alone put back as stored (`was`); `at` is its dotted path
 * for an error. An edited endpoint is kept as typed.
 */
function unmaskRole(was: unknown, rc: unknown, at: string, errors: { path: string; message: string }[]): unknown {
  if (typeof was !== "object" || was === null || typeof rc !== "object" || rc === null || Array.isArray(rc)) return rc;
  for (const slot of ENDPOINT_SLOTS) {
    const storedHolder = slot.pick(was as Record<string, unknown>);
    const holder = slot.pick(rc as Record<string, unknown>);
    const wasEndpoint = storedHolder?.endpoint;
    const endpoint = holder?.endpoint;
    if (!holder || typeof wasEndpoint !== "string" || !wasEndpoint || typeof endpoint !== "string") continue;
    const masked = hideUserinfo(wasEndpoint);
    if (masked === wasEndpoint) continue;
    const set = (v: string) => (rc = slot.put(rc as Record<string, unknown>, { ...holder, endpoint: v }));
    if (endpoint === masked) set(wasEndpoint);
    else {
      // still `scheme://***@rest`: the user changed the rest (a port, a path) and left the masked userinfo alone
      const m = MASKED.exec(endpoint);
      const info = USERINFO_OF.exec(wasEndpoint);
      if (m && info) {
        if (sameOrigin(wasEndpoint, endpoint)) set(`${m[1]}${info[2]}@${endpoint.slice(m[0].length)}`);
        else errors.push({ path: slot.path(at), message: "retype the user name and password for the new host" });
      }
    }
  }
  return rc;
}

/**
 * A saved config from the page with each endpoint the user left alone put back as stored: a role whose endpoint
 * (or helper endpoint) still reads as the masked stored one keeps the stored address, and so does each entry of an
 * escalation list, matched by its place in the list. An edited endpoint is saved as typed.
 */
async function unmaskEndpoints(root: string, next: unknown, deps: ApiDeps): Promise<{ body: unknown; errors: { path: string; message: string }[] }> {
  const errors: { path: string; message: string }[] = [];
  const roles = objectBody(objectBody(next).roles);
  let stored: Config;
  try {
    stored = await loadPlaceConfig(root, deps);
  } catch {
    return { body: next, errors };
  }
  const out: Record<string, unknown> = { ...roles };
  for (const role of ROLES) {
    const was: unknown = stored.roles[role];
    const rc = out[role];
    if (Array.isArray(was) && Array.isArray(rc)) out[role] = rc.map((entry: unknown, i) => unmaskRole(was[i], entry, `${role}.${i}`, errors));
    else if (!Array.isArray(was)) out[role] = unmaskRole(was, rc, role, errors);
  }
  return { body: "roles" in objectBody(next) ? { ...objectBody(next), roles: out } : next, errors };
}

/**
 * The role's check for the page's chip. An escalation list is checked entry by entry: it passes when every entry
 * does, and the message and notes name each entry.
 */
async function checkForPage(config: Config, role: RoleName) {
  const entries = roleChecks(config, [role]);
  if (entries.length === 1) return { ...(await checkRole(config, role)), notes: roleNotes(config, role) };
  const each = [];
  for (const e of entries) each.push({ label: e.label, check: await checkRole(e.config, role), notes: roleNotes(e.config, role) });
  const signIn = each.find((x) => x.check.signIn)?.check.signIn;
  return {
    ok: each.every((x) => x.check.ok),
    ...(each.some((x) => x.check.warn) ? { warn: true } : {}),
    message: each.map((x) => `${x.label}: ${x.check.message}`).join("; "),
    ...(signIn ? { signIn } : {}),
    notes: each.flatMap((x) => x.notes.map((n) => `${x.label}: ${n}`)),
  };
}

/** The workspace as the page shows it: each member's path, branch, whether it is clean and its test command; the skipped folders. */
async function workspaceState(ws: Workspace, config: Config | null) {
  const members = [];
  for (const m of ws.members) {
    const ref = await currentBranch(m.repo).catch(() => null);
    members.push({
      name: m.name, repo: m.repo, branch: ref ? ref.replace(/^refs\/heads\//, "") : null,
      clean: await isClean(m.repo).catch(() => null), tests: config ? await memberTests(ws, config, m.name) : null,
    });
  }
  return { file: ws.file, folder: ws.folder, members, notes: ws.notes };
}

async function state(root: string, deps: ApiDeps): Promise<ApiResult> {
  const ws = deps.workspace;
  let config = null;
  let configError: string | null = null;
  try {
    config = await loadPlaceConfig(root, deps);
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    configError = e.message;
  }
  const rules: Record<string, { text: string; tokens: number }> = {};
  if (!ws) for (const n of RULE_NAMES) rules[n] = await readRule(root, n);
  const levels = [];
  if (ws) for (const l of workspaceLevels(ws)) levels.push(await readLevel(l));
  // Only the variable's name and whether it is set; the value never leaves this process.
  const keys: Record<string, { name: string; set: boolean }> = {};
  if (config) {
    for (const role of ROLES) {
      const rc = roleConfig(config, role);
      if (rc !== "none" && rc.api_key_env) keys[role] = { name: rc.api_key_env, set: Boolean(process.env[rc.api_key_env]) };
    }
  }
  const [agents, endpoints] = await Promise.all([detectAgents(), detectEndpoints()]);
  return ok({
    config: config && pageConfig(config), configError, keys, detected: { agents, endpoints }, rules, runs: await runList(stateDir(root, deps)),
    workspace: ws ? await workspaceState(ws, config) : null, ...(ws ? { levels } : {}),
  });
}

/** A run file the page shows: prompt, plan, round notes and test output, a workspace member's `tests-<round>-<member>.txt` too. */
function shownFile(n: string, members: readonly string[]): boolean {
  if (n === "prompt.md" || n === "plan.md" || /^round-[\w-]+\.md$/.test(n) || /^tests-[\w-]+\.txt$/.test(n)) return true;
  // a member name may hold any character but a slash; it is compared, never put in a pattern
  return members.some((m) => n.endsWith(`-${m}.txt`) && /^tests-[\w-]+-$/.test(n.slice(0, -(m.length + 4))));
}

/** Each member of a workspace run: whether its patch is applied, and what changed in its worktree while there is one. */
async function memberChanges(status: Status) {
  const out = [];
  const closed = status.state === "applied" || status.state === "discarded";
  for (const m of status.members ?? []) {
    const applied = status.state === "applied" || (status.applied ?? []).includes(m.name);
    const ref = m.snapshots.start;
    let changes: string | null = null;
    if (!closed && !applied && ref && (await runTreeAlive(m.worktree)) && (await hasRef(m.worktree, ref))) changes = await diffStatSince(m.worktree, ref, m.links);
    out.push({ name: m.name, applied, changes });
  }
  return out;
}

async function runDetail(root: string, id: string, deps: ApiDeps): Promise<ApiResult> {
  if (!RUN_ID.test(id)) return fail(404, `no run named ${id}`);
  const dir = join(stateDir(root, deps), "runs", id);
  let status;
  try {
    status = await readStatus(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return fail(404, `no run named ${id}`);
    throw e;
  }
  const members = status.members?.map((m) => m.name) ?? [];
  const names = (await readdir(dir)).filter((n) => shownFile(n, members)).sort();
  const files: Record<string, string> = {};
  for (const n of names) {
    const t = await readCapped(join(dir, n));
    if (t !== undefined) files[n] = t;
  }
  return ok({ status, files, ...(status.members ? { members: await memberChanges(status) } : {}) });
}

/** Whether a queue worker is running: it holds the worker lock, or is the one this server started a moment ago. */
async function workerLive(root: string, deps: ApiDeps): Promise<boolean> {
  if (await lockHeld(workerLockPath(deps.workspace ?? root))) return true;
  return deps.started.pid !== null && pidAlive(deps.started.pid);
}

async function queueState(root: string, deps: ApiDeps): Promise<ApiResult> {
  const skipped: string[] = [];
  const items = await listQueued(deps.workspace ?? root, { onSkip: (name, why) => skipped.push(`${name}: ${why}`) });
  return ok({ items: items.map((i) => ({ ...i, headline: headline(i.prompt) })), worker: await workerLive(root, deps), skipped });
}

async function queueAdd(root: string, body: unknown, deps: ApiDeps): Promise<ApiResult> {
  const prompt = objectBody(body).prompt;
  if (typeof prompt !== "string" || !prompt.trim()) return fail(400, "write what to build");
  if (prompt.length > PROMPT_MAX) return fail(400, `a prompt is at most ${PROMPT_MAX} characters; this one has ${prompt.length}`);
  const problem = oneWordProblem(prompt);
  if (problem) return fail(400, problem);
  const item = await addQueued(deps.workspace ?? root, prompt);
  return ok({ item });
}

async function queueRemove(root: string, id: string, deps: ApiDeps): Promise<ApiResult> {
  const place = deps.workspace ?? root;
  if (await removeQueued(place, id)) return ok({ message: `Removed ${id}.` });
  const found = (await listQueued(place)).find((i) => i.id === id);
  return found ? fail(409, `${id} is running; it leaves the queue when its run ends`) : fail(404, `nothing in the queue is called ${id}`);
}

async function queueWork(root: string, deps: ApiDeps): Promise<ApiResult> {
  // taken before the first await: of two requests at once, only one gets past here
  if (deps.starting) return fail(409, "a queue worker is already starting");
  deps.starting = true;
  try {
    if (await workerLive(root, deps)) return fail(409, `a queue worker is already running in this ${deps.workspace ? "workspace" : "project"}`);
    const pid = deps.spawnWorker(root, deps.workspace);
    if (pid === undefined) return ok({ started: false, message: `the worker did not start; see ${queueLabel(deps.workspace ?? root)}/worker.log` });
    deps.started.pid = pid;
    return ok({ started: true, pid });
  } finally {
    deps.starting = false;
  }
}

/** apply and discard: the shared core, with the lines the CLI would print. A workspace run's apply may name one member (`only`). */
async function settle(root: string, id: string, how: typeof applyRun, deps: ApiDeps, body?: unknown): Promise<ApiResult> {
  const only = objectBody(body).only;
  if (only !== undefined && typeof only !== "string") return fail(400, "only must be a member name");
  const r = await how(root, id, undefined, { ...(deps.workspace ? { workspace: deps.workspace } : {}), ...(only !== undefined ? { only } : {}) });
  const message = r.lines.join("\n");
  if (r.code === 0) return ok({ message });
  return fail(r.missing ? 404 : 400, message);
}

function objectBody(body: unknown): Record<string, unknown> {
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** Routes one authenticated API request. Returns null when the path is not an API path. */
export async function handleApi(root: string, method: string, pathname: string, body: unknown, deps: ApiDeps = apiDeps()): Promise<ApiResult | null> {
  if (!pathname.startsWith("/api/")) return null;
  let parts: string[];
  try {
    parts = pathname.split("/").slice(2).map((p) => decodeURIComponent(p));
  } catch {
    return fail(400, "the address has a bad %-escape");
  }
  const [a, b, c, d] = parts;
  const route = `${method} /${[a, b ? ":x" : "", c, d ? ":y" : ""].filter(Boolean).join("/")}`;
  try {
    switch (route) {
      case "GET /state":
        return await state(root, deps);
      case "PUT /config": {
        const un = await unmaskEndpoints(root, body, deps);
        if (un.errors.length) return { status: 400, body: { errors: un.errors } };
        const r = deps.workspace ? await saveWorkspaceConfig(deps.workspace, un.body) : await saveConfig(root, un.body);
        return r.ok ? ok({ ok: true }) : { status: 400, body: { errors: r.errors } };
      }
      case "PUT /rules/:x": {
        if (!isRule(b!)) return fail(404, `no rules file named ${b}`);
        const text = objectBody(body).text;
        if (typeof text !== "string") return fail(400, "text must be a string");
        return await putRule(root, b, text, body, deps);
      }
      case "POST /rules/:x/reset": {
        if (!isRule(b!) || c !== "reset") return fail(404, `no rules file named ${b}`);
        return await putRule(root, b, STARTER_RULES[b], body, deps);
      }
      case "POST /check/:x": {
        if (!isRole(b!)) return fail(404, `no role named ${b}`);
        return ok(await checkForPage(await loadPlaceConfig(root, deps), b));
      }
      case "POST /models/:x": {
        if (!isRole(b!)) return fail(404, `no role named ${b}`);
        return await roleModels(root, b, body, deps);
      }
      case "POST /signin/:x": {
        if (!isRole(b!)) return fail(404, `no role named ${b}`);
        return await signIn(root, b, deps);
      }
      case "POST /detect":
        return ok({ agents: await detectAgents(), endpoints: await detectEndpoints() });
      case "GET /runs":
        return ok({ runs: await runList(stateDir(root, deps)) });
      case "GET /queue":
        return await queueState(root, deps);
      case "POST /queue":
        return await queueAdd(root, body, deps);
      case "POST /queue/:x":
        return b === "work" ? await queueWork(root, deps) : fail(404, "not found");
      case "DELETE /queue/:x":
        return await queueRemove(root, b!, deps);
      case "POST /runs/:x/apply":
        return await settle(root, b!, applyRun, deps, body);
      case "POST /runs/:x/discard":
        return await settle(root, b!, discardRun, deps);
      case "GET /runs/:x":
        return await runDetail(root, b!, deps);
      case "POST /runs/:x/restore/:y": {
        if (c !== "restore") return fail(404, "not found");
        const r = await restoreRun(root, b!, d!, deps.workspace);
        return r.ok ? ok({ message: r.message }) : fail(r.message.startsWith("no run") ? 404 : 400, r.message);
      }
      default:
        return fail(404, "not found");
    }
  } catch (e) {
    if (e instanceof LockError) return fail(409, `a run is active (${e.runId}); wait for it to finish`);
    if (e instanceof ConfigError || e instanceof LevelRefused) return fail(400, e.message);
    return fail(500, e instanceof Error ? e.message : String(e));
  }
}

