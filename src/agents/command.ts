import { copyFile, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative } from "node:path";
import { DIR } from "../constants.js";
import type { RoleConfig } from "../config/schema.js";
import { randomUUID } from "node:crypto";
import { addUsage } from "../cost/usage.js";
import { SESSION_GONE } from "./session.js";
import { finishResult, runProcess, type RawResult } from "./process.js";
import type { Preset } from "./presets.js";
import { readRules, warnOnce, workspaceReadRoots } from "./scope.js";
import { splitUserinfo, stripUserinfo } from "../util/userinfo.js";
import { scrub } from "./endpoint.js";
import type { Agent, AgentResult, AgentTask } from "./types.js";

/** Write `<name>.with-rules.md` (rules, blank line, prompt) next to the prompt file; the original stays untouched. */
async function withRules(task: AgentTask): Promise<AgentTask> {
  if (!task.systemText) return task;
  const base = basename(task.promptFile, extname(task.promptFile));
  const file = join(dirname(task.promptFile), `${base}.with-rules.md`);
  const prompt = await readFile(task.promptFile, "utf8");
  await writeFile(file, `${task.systemText}\n\n${prompt}`);
  return { ...task, promptFile: file };
}

async function ensureParent(file: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
}

/** If the agent exited 0 and wrote no output file, use parsed (or raw) stdout. Empty stays a failure. */
async function fillOutput(task: AgentTask, raw: RawResult, parse?: (s: string) => string | null): Promise<void> {
  if (raw.exitCode !== 0 || !task.outputFile || (await hasContent(task.outputFile))) return;
  const text = parse?.(raw.stdout) ?? raw.stdout.trim();
  if (!text) return;
  await ensureParent(task.outputFile);
  await writeFile(task.outputFile, text);
}

async function hasContent(file: string): Promise<boolean> {
  try {
    return (await readFile(file, "utf8")).length > 0;
  } catch {
    return false;
  }
}

/** Windows caps a command line near 32k characters; fail early with a clear message instead of a spawn error. */
export const WIN_ARGV_LIMIT = 30000;

export function argvTooLong(bin: string, argv: string[], platform: string = process.platform): string | null {
  if (platform !== "win32") return null;
  const len = argv.join(" ").length;
  return len > WIN_ARGV_LIMIT
    ? `${bin}: command line is ${len} characters, over the ${WIN_ARGV_LIMIT} limit on Windows; shorten the prompt or rules`
    : null;
}

/**
 * On Windows, npm installs tools as .cmd shims, and execa refuses an argument with a line break for those.
 * So a prompt that would go in argv is replaced by a one-line pointer to the file that holds it.
 */
export function argvPrompt(promptFile: string, promptText: string, platform: string): string {
  return platform === "win32" ? `Read the task in ${promptFile} and do it.` : dashSafe(promptText);
}

/**
 * The prompt file to name in that pointer. Tools that confine file reads to their workspace can't reach the
 * project's run folder from a worktree run, so when the file is outside the agent's cwd a copy goes under
 * `<cwd>/.pairloop/runs/<run-id>/`, which snapshots, diffs and result.patch leave out. In a workspace run the cwd is
 * the working folder, so the copy sits beside the member trees, never in one (no member may be named `.pairloop`), and
 * the endpoint editor and the helper never list or read it: they see only files inside a member.
 */
export async function readablePromptFile(task: Pick<AgentTask, "cwd" | "runDir">, file: string): Promise<string> {
  const rel = relative(task.cwd, file);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return file;
  const copy = join(task.cwd, DIR, "runs", basename(task.runDir), basename(file));
  await ensureParent(copy);
  await copyFile(file, copy);
  return copy;
}

/** The Read rules for a workspace task, with one warning for anything left out. */
async function scopeFor(task: AgentTask): Promise<{ rules: string[] }> {
  const { roots, notes } = await workspaceReadRoots(task);
  const { rules, skipped } = readRules(roots);
  for (const n of notes) warnOnce(task.runDir, n);
  if (skipped.length) warnOnce(task.runDir, `no read rule for ${skipped.map((s) => JSON.stringify(s)).join(", ")} (a character in the name can't be written safely into a Claude Code rule); reads there will be refused`);
  return { rules };
}

/** A prompt passed as an argv element must never start with "-", or the tool may parse it as a flag. */
export function dashSafe(prompt: string): string {
  return prompt.startsWith("-") ? `Instructions:\n${prompt}` : prompt;
}

/** Keys shorter than this are dummies ("x", "ollama" is longer); hiding one would garble the whole report. */
const MIN_KEY = 4;

/**
 * The result with the role's key (from api_key_env, which a preset may hand the tool) and the endpoint's user and
 * password hidden from stdout, stderr and the error, so a tool that echoes them can't carry them into the log, a
 * reason or the saved output. Output files the tool wrote itself are read later and are not touched.
 */
function hideSecrets(res: AgentResult, rc: RoleConfig): AgentResult {
  const key = rc.api_key_env ? process.env[rc.api_key_env] ?? "" : "";
  const { secrets, fragments, names } = rc.endpoint ? splitUserinfo(rc.endpoint) : { secrets: [], fragments: [], names: [] };
  const all = [key.length >= MIN_KEY ? key : "", ...secrets].filter(Boolean);
  const parts = [...fragments, ...names];
  if (!all.length && !parts.some((p) => p.length >= MIN_KEY)) return res;
  const hide = (t: string) => scrub(t, all, parts);
  return {
    ...res, stdout: hide(res.stdout), stderr: hide(res.stderr), ...(res.error ? { error: hide(res.error) } : {}),
    ...(res.limit ? { limit: { ...res.limit, message: hide(res.limit.message) } } : {}),
  };
}

/**
 * claude-code gets one `--allowedTools=<a,b,c>` however many parts want to add to it (the read-only list or the workspace
 * read rules, and the helper's tools). The merged flag sits where the first one was; the `=` form keeps the variadic
 * flag from swallowing a positional argument after it.
 */
export function mergeAllowedTools(argv: string[]): string[] {
  const rules: string[] = [];
  const rest: string[] = [];
  let at = -1;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    let value: string | undefined;
    if (a === "--allowedTools" && i + 1 < argv.length) value = argv[++i]!;
    else if (a.startsWith("--allowedTools=")) value = a.slice("--allowedTools=".length);
    if (value === undefined) {
      rest.push(a);
      continue;
    }
    if (at < 0) at = rest.length;
    rules.push(...value.split(",").filter(Boolean));
  }
  if (at < 0) return argv;
  rest.splice(at, 0, `--allowedTools=${[...new Set(rules)].join(",")}`);
  return rest;
}

export class CommandAgent implements Agent {
  /**
   * `binOverride` is test-only: it replaces the preset's bin, e.g. [process.execPath, fixturePath].
   */
  constructor(
    readonly name: string,
    private readonly preset: Preset,
    private readonly rc: RoleConfig,
    private readonly binOverride?: string[],
    /** Injected in tests; the real platform otherwise. */
    private readonly platform: string = process.platform,
  ) {}

  get canDisableTools(): true | undefined {
    return this.preset.canDisableTools;
  }

  get sessions(): Agent["sessions"] {
    const s = this.preset.sessions;
    if (!s) return undefined;
    const bin = this.binOverride ?? [this.preset.bin];
    return {
      newId: async (cwd) => {
        if (!s.create) return randomUUID();
        const raw = await runProcess([...bin, ...s.create.argv], { cwd, timeoutMs: 30000 });
        const id = raw.exitCode === 0 ? s.create.parse(raw.stdout) : null;
        if (!id) throw new Error(`${this.preset.bin} ${s.create.argv.join(" ")} gave no id${raw.stderr.trim() ? `: ${raw.stderr.trim()}` : ""}`);
        return id;
      },
    };
  }

  async run(task: AgentTask): Promise<AgentResult> {
    let res = await this.attempt(task);
    // A fork resumes its source session too, so a fork of a gone session falls back the same way, as a plain new session.
    const resumes = !!task.session?.resume || !!task.session?.forkFrom;
    // Only the tool's own error text counts: stdout can quote anything (a reviewer reading code that says "session
    // expired"), and a call that was stopped or timed out didn't fail because of its session.
    const gone = !res.ok && !res.timedOut && !task.signal?.aborted && SESSION_GONE.test(`${res.stderr}\n${res.error ?? ""}`);
    if (resumes && gone && this.sessions) {
      // The session is gone (cleaned up, or another machine): run the same task once in a new one. Both calls were paid for.
      const id = await this.sessions.newId(task.cwd).catch(() => null);
      if (id) {
        const again = await this.attempt({ ...task, session: { id, resume: false } });
        const usage = addUsage(res.usage, again.usage);
        const costs = [res.costUsd, again.costUsd].filter((c): c is number => typeof c === "number");
        res = {
          ...again,
          durationMs: res.durationMs + again.durationMs,
          ...(usage ? { usage } : {}),
          ...(costs.length ? { costUsd: costs.reduce((a, b) => a + b, 0) } : {}),
          session: { id, resumed: false, fellBack: true },
        };
      }
    }
    return hideSecrets(res, this.rc);
  }

  /** The session flags for this call, and the session the result will name. */
  private sessionFor(task: AgentTask): { args: string[]; id: string; resumed: boolean } | null {
    const s = this.preset.sessions;
    const want = task.session;
    if (!s || !want) return null;
    if (want.forkFrom && s.fork) return { args: s.fork(want.forkFrom), id: want.id, resumed: false };
    return want.resume ? { args: s.resume(want.id), id: want.id, resumed: true } : { args: s.start(want.id), id: want.id, resumed: false };
  }

  private async attempt(task: AgentTask): Promise<AgentResult> {
    const res = await this.attemptCall(task);
    const sess = this.sessionFor(task);
    if (!sess) return res;
    const fork = !!task.session?.forkFrom && !!this.preset.sessions?.fork;
    // A fork's id exists only in its reply; without one there is no session to keep, so the result names none.
    const id = fork ? this.preset.sessions?.parseSessionId?.(res.stdout) ?? null : sess.id;
    return id ? { ...res, session: { id, resumed: sess.resumed } } : res;
  }

  private async attemptCall(task: AgentTask): Promise<AgentResult> {
    const start = Date.now();
    try {
      // On Windows the rules can't ride in a flag value (line breaks). A tool with a rules-file flag
      // gets a file; any other goes at the top of the prompt.
      const win = this.platform === "win32";
      const viaFile = win && this.preset.rulesVia === "flag" && !!this.preset.rulesFileFlag && !!task.systemText;
      const rulesInPrompt = this.preset.rulesVia === "prompt" || (win && !viaFile);
      let ruleArgs: string[] = [];
      let t = task;
      if (viaFile) {
        const f = join(task.runDir, `${task.role}.system.md`);
        await ensureParent(f);
        await writeFile(f, task.systemText);
        ruleArgs = [this.preset.rulesFileFlag!, f];
        t = { ...task, systemText: "" };
      } else if (rulesInPrompt) {
        t = { ...(await withRules(task)), systemText: "" };
      }
      if (task.members?.length && this.preset.bin === "claude" && !task.noTools) t = { ...t, readRoots: await scopeFor(task) };
      const promptText = await readFile(t.promptFile, "utf8");
      const pointTo = win && this.preset.promptVia === "argv" ? await readablePromptFile(t, t.promptFile) : t.promptFile;
      const argv = [
        ...(this.binOverride ?? [this.preset.bin]),
        ...(this.preset.bin === "claude"
          ? mergeAllowedTools([
              ...this.preset.argv(t, this.rc, argvPrompt(pointTo, promptText, this.platform)),
              ...(t.mcpConfigPath && this.preset.helperArgs ? this.preset.helperArgs(t.mcpConfigPath) : []),
            ])
          : [
              ...this.preset.argv(t, this.rc, argvPrompt(pointTo, promptText, this.platform)),
              ...(t.mcpConfigPath && this.preset.helperArgs ? this.preset.helperArgs(t.mcpConfigPath) : []),
            ]),
        ...(this.sessionFor(t)?.args ?? []),
        ...ruleArgs,
        ...(this.rc.extra_args ?? []),
      ];
      const tooLong = argvTooLong(argv[0] ?? this.preset.bin, argv, this.platform);
      if (tooLong) {
        return {
          ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "",
          durationMs: Date.now() - start, error: tooLong,
        };
      }
      const stream = this.preset.streamLine;
      // the tool names files by their real path; the tree may be reached through a link (macOS's /var, /tmp)
      const streamCwd = stream ? await realpath(t.cwd).catch(() => t.cwd) : t.cwd;
      const raw = await runProcess(argv, {
        cwd: t.cwd,
        timeoutMs: t.timeoutMs,
        signal: t.signal,
        env: this.preset.env?.(this.rc),
        input: this.preset.promptVia === "stdin" ? promptText : undefined,
        ...(stream
          ? {
              stdoutLine: (line: string) => {
                const r = stream(line, streamCwd);
                if (r.activity) t.onActivity?.(r.activity);
                return r.keep;
              },
            }
          : {}),
      });

      // The tool says it failed in its own JSON: that text beats "exited with code 1".
      const cut = raw.timedOut || !!t.signal?.aborted;
      const failure = cut ? null : this.preset.parseFailure?.(raw.stdout);
      // Only a failed call's own error text is read for a usage limit: a good answer may quote anything.
      const limitIn = (text: string) => (cut ? null : this.preset.parseLimit?.(text, new Date()) ?? null);
      if (!cut && this.preset.parseBudgetStop?.(raw.stdout)) {
        // the tool stopped at the budget it was given; the reply carries what the call cost, which still counts
        const cost = this.preset.parseCost?.(raw.stdout);
        const usage = this.preset.parseUsage?.(raw.stdout);
        return {
          ok: false, exitCode: raw.exitCode, timedOut: false, stdout: raw.stdout, stderr: raw.stderr,
          durationMs: raw.durationMs, error: `${this.preset.bin} stopped at the spend figure it was given`,
          ...(cost === undefined ? {} : { costUsd: cost }),
          ...(usage ? { usage } : {}),
          budgetStop: true,
        };
      }
      if (failure) {
        const cost = this.preset.parseCost?.(raw.stdout);
        const usage = this.preset.parseUsage?.(raw.stdout);
        const limit = limitIn(`${failure}\n${raw.stderr}`);
        return {
          ok: false, exitCode: raw.exitCode, timedOut: false, stdout: raw.stdout, stderr: raw.stderr,
          durationMs: raw.durationMs, error: failure,
          ...(cost === undefined ? {} : { costUsd: cost }),
          ...(usage ? { usage } : {}),
          ...(limit ? { limit } : {}),
        };
      }
      await fillOutput(t, raw, this.preset.parseOutput);
      const result = await finishResult(t, raw);
      const cost = this.preset.parseCost?.(raw.stdout);
      const usage = this.preset.parseUsage?.(raw.stdout);
      const limit = result.ok ? null : limitIn(raw.stderr);
      return { ...result, ...(cost === undefined ? {} : { costUsd: cost }), ...(usage ? { usage } : {}), ...(limit ? { limit } : {}) };
    } catch (e) {
      return {
        ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "",
        durationMs: Date.now() - start, error: e instanceof Error ? e.message : String(e),
      };
    }
  }
}

const PLACEHOLDER = /\{(prompt_file|prompt|system_file|output_file|model|endpoint)\}/g;

/**
 * A user-defined agent from `agents:` in the config. The first element is the executable.
 * An element whose placeholder resolves to nothing is dropped, along with the flag before it.
 */
export function templateAgent(
  name: string,
  t: { read_only: string[]; edit: string[] },
  rc: RoleConfig,
  platform: string = process.platform,
): Agent {
  return {
    name,
    writesOutput: (mode) => (mode === "read_only" ? t.read_only : t.edit).some((e) => e.includes("{output_file}")),
    async run(task: AgentTask): Promise<AgentResult> {
      return hideSecrets(await attempt(task), rc);
    },
  };

  async function attempt(task: AgentTask): Promise<AgentResult> {
    const start = Date.now();
    try {
      const tpl = task.mode === "read_only" ? t.read_only : t.edit;
      const usesSystemFile = tpl.some((e) => e.includes("{system_file}"));
      // Without {system_file} the rules would be lost, so they ride in the prompt.
      const eff = usesSystemFile ? task : await withRules(task);
      const values: Record<string, string | undefined> = {
        prompt_file: eff.promptFile,
        model: task.model ?? rc.model,
        // argv is visible to every process on the machine; the user and password stay out of it
        endpoint: rc.endpoint && stripUserinfo(rc.endpoint),
        output_file: task.outputFile,
      };
      if (tpl.some((e) => e.includes("{prompt}"))) {
        const text = await readFile(eff.promptFile, "utf8");
        values.prompt = platform === "win32" ? argvPrompt(await readablePromptFile(eff, eff.promptFile), text, platform) : text;
      }
      if (usesSystemFile) {
        const f = join(task.runDir, `${task.role}.system.md`);
        await ensureParent(f);
        await writeFile(f, task.systemText);
        values.system_file = f;
      }
      const argv: string[] = [];
      for (const el of tpl) {
        let missing = false;
        const out = el.replace(PLACEHOLDER, (_, key: string) => {
          const v = values[key];
          if (v === undefined || v === null) missing = true;
          return v ?? "";
        });
        if (missing) {
          if (argv.length > 1 && argv[argv.length - 1]!.startsWith("-")) argv.pop();
          continue;
        }
        argv.push(out);
      }
      argv.push(...(rc.extra_args ?? []));
      const tooLong = argvTooLong(argv[0] ?? name, argv, platform);
      if (tooLong) {
        return {
          ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "",
          durationMs: Date.now() - start, error: tooLong,
        };
      }
      const raw = await runProcess(argv, { cwd: task.cwd, timeoutMs: task.timeoutMs, signal: task.signal });
      await fillOutput(task, raw);
      return await finishResult(task, raw);
    } catch (e) {
      return {
        ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "",
        durationMs: Date.now() - start, error: e instanceof Error ? e.message : String(e),
      };
    }
  }
}
