import { listModels, modelMismatch } from "../agents/models.js";
import { authHeaders, chat } from "../agents/endpoint.js";
import { runProcess } from "../agents/process.js";
import { PRESETS, type Preset } from "../agents/presets.js";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parse } from "yaml";
import { loadConfigWithWarnings, loadWorkspaceConfigWithWarnings, memberTests, type Config, type RoleName } from "../config/load.js";
import { payLine } from "../config/auth.js";
import { unpricedNote } from "../cost/limits.js";
import { roleChecks, roleConfig, roleEntries, type RoleConfig } from "../config/schema.js";
import { findOnPath, hideUserinfo, splitUserinfo } from "../detect/detect.js";
import { helperIgnoredNote, helperUnusedNote, roleHelper } from "../helper/wire.js";
import { resolveAgent } from "../agents/registry.js";
import { chains, fromPlannerBlocked, singleCallBlocked, type ChainRole } from "../run/sessions.js";
import { inspectLevel, loadRules, singleRepoSources, type RuleSources } from "../rules/load.js";
import { personalRulesDir } from "../rules/personal.js";
import { DIR, NAME } from "../constants.js";
import { currentBranch, isClean, repoTopLevel } from "../git/git.js";
import { sharingProblem } from "./init.js";
import type { Workspace } from "../workspace/file.js";
import { keptTreesWarning } from "../worktree/tree.js";
import { guard } from "./common.js";
import { isLocalEndpoint } from "../util/local.js";

export { isLocalEndpoint };

/** `warn` marks an ok check that could not verify something; doctor prints it as "warn". */
export type RoleCheck = {
  ok: boolean;
  message: string;
  warn?: boolean;
  /** Set when the tool is installed but signed out: its own sign-in command, to run in a terminal. */
  signIn?: { argv: string[]; command: string };
};


/** Config notes for a role that doctor prints as warn lines. They never fail the check. */
export function roleNotes(config: Config, role: RoleName): string[] {
  const rc = roleConfig(config, role);
  if (rc === "none") return [];
  const notes: string[] = [];
  const ignored = helperIgnoredNote(config, role);
  if (ignored) notes.push(ignored.slice(role.length + 2));
  const unused = helperUnusedNote(config, role);
  if (unused) notes.push(unused);
  // the same words a run says at its first such call
  const unpriced = unpricedNote(config, role);
  if (unpriced) notes.push(unpriced);
  if (!rc.agent && rc.endpoint && rc.api_key_env && rc.api !== "anthropic" && splitUserinfo(rc.endpoint).basic) {
    notes.push(
      `the key in ${rc.api_key_env} replaces the Basic auth from the endpoint address (api: openai sends one authorization header); use api_key_env or the address, not both`,
    );
  }
  if (!rc.agent) return notes;
  if (rc.endpoint && splitUserinfo(rc.endpoint).basic) {
    notes.push(
      `Basic auth from the endpoint address only applies when ${NAME} calls the endpoint itself; ${rc.agent} gets the address without the user name and password`,
    );
  }
  if (config.agents[rc.agent]) return notes;
  const preset = PRESETS[rc.agent];
  if (!preset) return notes;
  if (rc.agent === "claude-code" && rc.auth !== "api_key" && process.env.ANTHROPIC_API_KEY) {
    notes.push("ANTHROPIC_API_KEY is set, so claude may bill that key instead of your login; set auth: api_key to count it as cash, or unset it");
  }
  if (rc.model && preset.ignoresModel) notes.push(`${rc.agent} has no model option; the model setting is ignored`);
  if (preset.mayRefuseEdits && (role === "implementer" || role === "escalation")) {
    notes.push(`${rc.agent} may refuse edits it can't get approved; check its approval setting (add the flag under extra_args)`);
  }
  return notes;
}

/**
 * What doctor says when a role is set to chain sessions (sessions: chain, or its own session: chain) and its agent
 * can't: only the claude-code and cursor-agent presets can. Null when the role doesn't ask to chain, or can.
 */
export function sessionNote(config: Config, role: ChainRole): string | null {
  const rc = config.roles[role];
  if ((rc.session ?? config.sessions ?? "fresh") !== "chain") return null;
  let agent;
  try {
    agent = resolveAgent(config, role);
  } catch {
    return null; // the role's own check says what is wrong with it
  }
  if (!agent || chains(config, role, agent)) return null;
  return `roles.${role}: ${agent.name} starts a new session every call; sessions: chain has no effect for it`;
}

/** What doctor says when review.mode is single_call and the reviewer's agent can't run without tools; null when it can, or the mode is agent. */
export function singleCallNote(config: Config): string | null {
  let reviewer;
  try {
    reviewer = resolveAgent(config, "reviewer");
  } catch {
    reviewer = null; // the reviewer's own check says what is wrong with it
  }
  const why = singleCallBlocked(config, reviewer);
  return why ? `roles.reviewer: ${why}` : null;
}

/** What doctor says when review.from_planner is on and can't fork the planner's session; null when it can, or is off. */
export function fromPlannerNote(config: Config): string | null {
  let planner;
  try {
    planner = resolveAgent(config, "planner");
  } catch {
    planner = null; // the planner's own check says what is wrong with it
  }
  const why = fromPlannerBlocked(config, planner);
  return why ? `review.from_planner has no effect: ${why}` : null;
}

/**
 * Does the server answer GET <endpoint>/models with the auth headers a run sends? With no credentials to send, a
 * 401 or 403 still means something is listening; with credentials, it means they were refused.
 */
async function probeEndpoint(rc: { endpoint: string; api?: "openai" | "anthropic"; api_key_env?: string | null }): Promise<"answers" | "silent" | number> {
  try {
    const { clean, basic } = splitUserinfo(rc.endpoint);
    const key = rc.api_key_env ? (process.env[rc.api_key_env] ?? "") : "";
    const res = await fetch(`${clean.replace(/\/+$/, "")}/models`, {
      headers: authHeaders(rc.api, key, basic),
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) return "answers";
    if (res.status === 401 || res.status === 403) return key || basic ? res.status : "answers";
    return "silent";
  } catch {
    return "silent";
  }
}

/** Output tokens a small edit takes with search-and-replace blocks, for the minutes doctor quotes. */
const SMALL_EDIT_TOKENS = 1_500;
/** Below this an endpoint is called slow for everyday edits. */
const SLOW_TOKENS_PER_S = 5;
const SPEED_PROMPT = "Count from 1 to 100 in words, separated by commas. Reply with the list only.";

/**
 * Times one short answer (at most 64 tokens to a fixed tiny prompt) from a role's endpoint: how fast it writes once
 * it has started, and what that means for a small edit. Only endpoints on this machine, unless `all` (a hosted one
 * costs money). Null when it isn't timed; a failure is a warning, never a failed check.
 */
export async function checkSpeed(
  rc: { endpoint: string; model: string; api?: "openai" | "anthropic"; api_key_env?: string | null },
  opts: { all?: boolean; timeoutMs?: number } = {},
): Promise<{ warn: boolean; message: string } | null> {
  if (!opts.all && !isLocalEndpoint(rc.endpoint)) return null;
  const key = rc.api_key_env ? (process.env[rc.api_key_env] ?? "") : "";
  let first: { at: number; tokens: number } | null = null;
  let last = { at: 0, tokens: 0 };
  const started = Date.now();
  const r = await chat(rc, key, rc.model, undefined, SPEED_PROMPT, {
    timeoutMs: opts.timeoutMs ?? 60_000,
    maxTokens: 64,
    onTokens: (n) => {
      const now = { at: Date.now(), tokens: n };
      if (!first && n > 0) first = now;
      last = now;
    },
  });
  if (!r.ok) return { warn: true, message: `couldn't time it: ${r.error}` };
  const ended = Date.now();
  const f = first as { at: number; tokens: number } | null;
  // from the first token on, so reading the prompt doesn't count; a reply that came all at once is timed whole
  const writing = f && ended - f.at >= 100 && last.tokens > f.tokens ? { tokens: last.tokens - f.tokens, ms: ended - f.at } : { tokens: last.tokens, ms: ended - started };
  if (writing.tokens <= 0 || writing.ms <= 0) return { warn: true, message: "couldn't time it: the endpoint wrote nothing" };
  const rate = writing.tokens / (writing.ms / 1000);
  const editS = SMALL_EDIT_TOKENS / rate;
  const edit = editS < 45 ? "under a minute" : `about ${Math.max(1, Math.round(editS / 60))} min`;
  const message = `writes about ${Math.round(rate)} tokens/s; a small edit takes ${edit}`;
  return rate < SLOW_TOKENS_PER_S
    ? { warn: true, message: `${message}; slow for everyday edits; a hosted model or claude-code as implementer will be faster` }
    : { warn: false, message };
}

/** Runs the tool's own sign-in check (free, 15 s cap). */
async function checkSignIn(signIn: NonNullable<Preset["signIn"]>, bin: string): Promise<RoleCheck> {
  const raw = await runProcess([bin, ...signIn.argv], { cwd: process.cwd(), timeoutMs: 15000 });
  if (raw.timedOut) return { ok: false, warn: true, message: "the check timed out" };
  const r = signIn.parse(raw.stdout, raw.exitCode);
  return r.unknown ? { ok: false, warn: true, message: r.message } : { ok: r.ok, message: r.message };
}

/** Checks one role the way a run would use it: its program, its endpoint and its key variable. */
export async function checkRole(config: Config, role: RoleName): Promise<RoleCheck> {
  const rc = roleConfig(config, role);
  if (rc === "none") return { ok: true, message: "not used" };

  const good: string[] = [];
  const bad: string[] = [];
  let warned = false;
  let signIn: RoleCheck["signIn"];

  if (rc.agent) {
    const template = config.agents[rc.agent];
    const preset = template ? undefined : PRESETS[rc.agent];
    const bin = template ? template.edit[0] : preset?.bin;
    if (!bin) {
      bad.push(`unknown agent "${rc.agent}"`);
    } else {
      const found = await findOnPath(bin);
      if (!found) bad.push(`${rc.agent} not found on PATH`);
      else if (preset) {
        good.push(`${rc.agent} found at ${found} (${preset.verified ? "flags checked" : "flags not checked on this machine"})`);
        if (preset.signIn) {
          const s = await checkSignIn(preset.signIn, found);
          if (s.warn) {
            warned = true;
            good.pop();
            good.push(`${rc.agent} found at ${found}; could not check sign-in (${s.message})`);
          } else if (s.ok) good.push("signed in");
          else {
            bad.push(s.message);
            signIn = { argv: [found, ...preset.signIn.login], command: [preset.bin, ...preset.signIn.login].join(" ") };
          }
        }
      } else good.push(`${rc.agent} found at ${found}`);
    }
  }

  if (rc.endpoint) {
    const shown = hideUserinfo(rc.endpoint);
    const probe = await probeEndpoint({ ...rc, endpoint: rc.endpoint });
    if (probe === "answers") good.push(`${shown} answers`);
    else if (probe === "silent") bad.push(`no answer from ${shown}`);
    else if (probe === 403) {
      warned = true;
      good.push(`${shown} answers, but the key may lack permission to list models (HTTP 403)`);
    } else bad.push(`${shown} refused the credentials (HTTP ${probe})`);
  }

  if (rc.api_key_env) {
    if (process.env[rc.api_key_env]) good.push(`${rc.api_key_env} is set`);
    else bad.push(`${rc.api_key_env} is not set`);
  }

  const helper = helperIgnoredNote(config, role) || helperUnusedNote(config, role) ? undefined : roleHelper(config, role);
  if (helper) {
    const shown = hideUserinfo(helper.endpoint);
    const probe = await probeEndpoint(helper);
    if (probe === "answers") good.push(`helper ${shown} answers`);
    else if (probe === "silent") bad.push(`no answer from helper ${shown}`);
    else if (probe === 403) {
      warned = true;
      good.push(`helper ${shown} answers, but the key may lack permission to list models (HTTP 403)`);
    } else bad.push(`helper ${shown} refused the credentials (HTTP ${probe})`);
    if (helper.api_key_env) {
      if (process.env[helper.api_key_env]) good.push(`${helper.api_key_env} is set`);
      else bad.push(`${helper.api_key_env} is not set`);
    }
  }

  if (bad.length) return { ok: false, message: bad.join("; "), ...(signIn ? { signIn } : {}) };
  return warned ? { ok: true, warn: true, message: good.join("; ") } : { ok: true, message: good.join("; ") };
}

/**
 * `doctor`, or `doctor --workspace`: the roles once (from the workspace's config in a workspace), the rule levels,
 * then for a workspace each member's path, branch, whether it is clean, its test command, and the skipped folders.
 */
export async function doctorCommand(root: string, ws?: Workspace, opts: { speed?: boolean } = {}): Promise<number> {
  return guard(async () => {
    const { config, warnings } = ws ? await loadWorkspaceConfigWithWarnings(ws) : await loadConfigWithWarnings(root);
    for (const w of warnings) console.log(`warn config: ${w}`);
    let failed = false;
    const personal = personalRulesDir();
    const mine = await inspectLevel(personal);
    if (mine.hasText) console.log(`ok   rules: personal rules from ${personal}`);
    for (const n of mine.notes) console.log(`warn rules: ${n}`);
    const sources: RuleSources = ws
      ? { personal, workspace: join(ws.stateDir, "rules"), workspaceWithin: ws.stateDir, repos: ws.members.map((m) => ({ name: m.name, dir: join(m.repo, DIR, "rules"), within: m.repo })) }
      : singleRepoSources(root);
    if (ws) {
      for (const n of (await inspectLevel(sources.workspace!, ws.stateDir)).notes) console.log(`warn rules: ${n}`);
      for (const r of sources.repos) for (const n of (await inspectLevel(r.dir, r.within)).notes) console.log(`warn rules: ${n}`);
    }
    const answered: Array<{ label: string; rc: RoleConfig | "none" }> = [];
    const rulesRead = new Set<RoleName>();
    // escalation once per entry, each under its own label when the list has several
    for (const { role, label, config: c } of roleChecks(config)) {
      const r = await checkRole(c, role);
      const rc = roleConfig(c, role);
      if (!r.ok) failed = true;
      else answered.push({ label, rc });
      console.log(`${!r.ok ? "FAIL" : r.warn ? "warn" : "ok  "} ${label}: ${r.message}`);
      const paid = payLine(c, role, label);
      if (paid) console.log(`ok   pay ${paid}`);
      for (const note of roleNotes(c, role)) console.log(`warn ${label}: ${note}`);
      const session = role === "escalation" ? null : sessionNote(c, role);
      if (session) console.log(`warn ${session}`);
      if (r.ok && rc !== "none" && rc.model) {
        // a list that can't be had says nothing here: the check above has already said what's wrong, if anything is
        const odd = modelMismatch(role, rc, await listModels(rc, { custom: Object.keys(config.agents) }), NAME);
        if (odd) console.log(`warn ${label}: ${odd}`);
      }
      if (rc !== "none" && !rulesRead.has(role)) {
        rulesRead.add(role);
        const rules = await loadRules(sources, role, config.rules.max_tokens);
        if (rules.warning) console.log(`warn ${role}: ${rules.warning}`);
      }
    }
    const fork = fromPlannerNote(config);
    if (fork) console.log(`warn ${fork}`);
    const single = singleCallNote(config);
    if (single) console.log(`warn ${single}`);
    await speedLines(answered, opts.speed === true);
    const top = ws ? await repoTopLevel(ws.folder) : root;
    const share = top === null ? null : await sharingProblem(top, ws ? relative(top, ws.stateDir) : DIR);
    if (share) console.log(`warn git: ${share}`);
    if (ws) {
      await memberLines(ws, config);
      const unchecked = uncheckedOutsideRepo(config);
      if (unchecked.length) {
        const have = unchecked.length === 1 ? "hasn't" : "haven't";
        console.log(`warn workspace: ${unchecked.join(", ")} ${have} been checked running in a folder that isn't a git repo, which a workspace run's working folder is; if a step fails to start, read the tool's own error`);
      }
      return failed ? 1 : 0;
    }
    if (!(await setsWorktreeDefault(root))) console.log(`warn worktree: ${IN_PLACE_NOTE}`);
    if (config.tests.command) console.log(`ok   tests: ${baselineNote(config.tests.baseline)}`);
    const kept = await keptTreesWarning(root, config.tests.command);
    if (kept) console.log(`warn tests: ${kept}`);
    return failed ? 1 : 0;
  });
}

/**
 * The speed of each endpoint the roles call themselves, timed once per endpoint and model, on one line naming the
 * roles that use it. Only roles whose check passed: one whose endpoint doesn't answer, or whose key isn't set, has
 * said so already.
 */
async function speedLines(roles: Array<{ label: string; rc: RoleConfig | "none" }>, all: boolean): Promise<void> {
  const groups = new Map<string, { rc: { endpoint: string; model: string; api?: "openai" | "anthropic"; api_key_env?: string | null }; roles: string[] }>();
  for (const { label: role, rc } of roles) {
    if (rc === "none" || rc.agent || !rc.endpoint || !rc.model) continue;
    const id = JSON.stringify([rc.endpoint, rc.model, rc.api ?? "openai", rc.api_key_env ?? null]);
    const g = groups.get(id) ?? { rc: { ...rc, endpoint: rc.endpoint, model: rc.model }, roles: [] };
    g.roles.push(role);
    groups.set(id, g);
  }
  for (const g of groups.values()) {
    const r = await checkSpeed(g.rc, { all });
    if (r) console.log(`${r.warn ? "warn" : "ok  "} speed ${g.roles.join(", ")}: ${r.message}`);
  }
}

/** What doctor says about tests.baseline when there is a test command. */
export function baselineNote(on: boolean): string {
  return on
    ? "a new run runs tests.command once before any change and stops if it can't run, such as a missing program or package (--allow-failing-tests carries on; tests.baseline: false skips the check for a slow suite)"
    : "tests.baseline is false, so a run doesn't check that the tests pass before its change";
}

export const IN_PLACE_NOTE = "in-place runs: set worktree.default: true to work in a worktree and keep your own files free";

/** True when the project's config says worktree.default itself; a config from before 0.1.2 leaves it out and runs in place. */
async function setsWorktreeDefault(root: string): Promise<boolean> {
  const raw = await readFile(join(root, DIR, "config.yaml"), "utf8").then((t) => parse(t) as unknown, () => null);
  const wt = (raw as { worktree?: unknown } | null)?.worktree;
  return typeof wt === "object" && wt !== null && "default" in wt;
}

/**
 * The presets the roles use that haven't been checked running in a folder that isn't a git repo, in role order. A
 * custom agent of the same name is the user's own and isn't counted.
 */
export function uncheckedOutsideRepo(config: Config): string[] {
  const names = new Set<string>();
  for (const { rc } of roleEntries(config)) {
    if (!rc.agent || config.agents[rc.agent]) continue;
    const preset = PRESETS[rc.agent];
    if (preset && !preset.checkedOutsideRepo) names.add(rc.agent);
  }
  return [...names];
}

/** One line per member (path, branch, clean or changed), one per member's test command, then the skipped folders. */
async function memberLines(ws: Workspace, config: Config): Promise<void> {
  for (const m of ws.members) {
    const ref = await currentBranch(m.repo);
    const branch = ref ? ref.replace(/^refs\/heads\//, "") : "(detached)";
    // a changed member is fine: a run starts from its HEAD plus those changes
    console.log(`ok   member ${m.name}: ${m.repo}, branch ${branch}, ${(await isClean(m.repo)) ? "clean" : "changed"}`);
    const t = await memberTests(ws, config, m.name);
    if (t.command) console.log(`ok   tests ${m.name}: ${t.command}`);
    else console.log(`warn tests ${m.name}: none${t.note ? ` (${t.note})` : ""}`);
  }
  for (const n of ws.notes) console.log(`warn workspace: ${n}`);
}
