import { cursorStreamLine, type StreamLine } from "./cursor-stream.js";
import { join } from "node:path";
import type { RoleConfig } from "../config/schema.js";
import { stripUserinfo } from "../util/userinfo.js";
import type { Usage } from "../cost/usage.js";
import { parseClaudeLimit, parseCursorLimit, type UsageLimit } from "./limit.js";
import type { AgentTask } from "./types.js";

/** One model a tool or endpoint offers: the id that goes in `model:`, and the name people know it by. */
export type ModelEntry = { id: string; label: string };

export type Preset = {
  /** Executable name. argv() does not include it. */
  bin: string;
  /** true only when the flags were checked against `<bin> --help` on a real machine. */
  verified: boolean;
  /** Can this tool run without editing files? Planner and reviewer need it. */
  readOnly: boolean;
  /** How the prompt reaches the tool: on stdin, or inside argv. */
  promptVia: "stdin" | "argv";
  /** Where the rules text goes: a system-prompt flag, or prepended to the prompt file. */
  rulesVia: "flag" | "prompt";
  /** Arguments after the bin. promptText is the prompt file's text (used when promptVia is "argv"). */
  argv(task: AgentTask, rc: RoleConfig, promptText: string): string[];
  /** Extra child environment, e.g. a key copied from the env var named in api_key_env. */
  env?(rc: RoleConfig): Record<string, string>;
  parseCost?(stdout: string): number | null;
  /** The tokens the tool says it used; null when its output holds no usage. */
  parseUsage?(stdout: string): Usage | null;
  parseOutput?(stdout: string): string | null;
  /** The tool's own error text when its output says it failed (`is_error: true`), else null. */
  parseFailure?(stdout: string): string | null;
  /** The plan's usage limit when a failed call's error text (the JSON `result`, or stderr) says it was reached, else null. */
  parseLimit?(text: string, now: Date): UsageLimit | null;
  /** True when the output says the tool stopped the call at the spend figure it was given (a budget flag). */
  parseBudgetStop?(stdout: string): boolean;
  /**
   * For a tool that streams its session on stdout: reads each line as it arrives, says what the agent is doing (for
   * the progress line), and whether the line is kept for the parsers above. Lines it drops never reach them.
   */
  streamLine?(line: string, cwd: string): StreamLine;
  /**
   * The variable the tool reads its API key from. Only a preset that has one can take `auth: api_key` without an
   * endpoint: pairloop copies the key from api_key_env into it.
   */
  keyVar?: string;
  /** Flags that hand the tool an MCP config file (helper mode). Absent: the tool can't use a helper. */
  helperArgs?(mcpConfigPath: string): string[];
  /** The tool has no model option, so a role's `model:` is ignored. doctor warns. */
  ignoresModel?: true;
  /** The tool may refuse an edit it can't get approved and still exit 0. doctor warns on edit roles. */
  mayRefuseEdits?: true;
  /**
   * Checked running in a folder that isn't a git repo, as a workspace run's working folder is. `doctor --workspace`
   * names the presets in use that weren't.
   */
  checkedOutsideRepo?: true;
  /** The tool can run with every tool turned off, so a task's `noTools` works. */
  canDisableTools?: true;
  /** A flag that takes a file of rules; used where the rules can't ride in a flag value (Windows). */
  rulesFileFlag?: string;
  /**
   * How to list the models `--model` takes: a fixed list, or a free command (arguments after the program) whose
   * output `parse` reads. Absent: there is no known way, and the settings page offers a text box.
   */
  models?: { builtin: ModelEntry[] } | { argv: string[]; parse(stdout: string): ModelEntry[] };
  /**
   * How a call starts, resumes or forks a session. `create` is for tools that hand out their own ids; without it
   * an id is a fresh UUID. `parseSessionId` reads the id a call ran in from its stdout (a fork's new id).
   */
  sessions?: {
    start(id: string): string[];
    resume(id: string): string[];
    fork?(fromId: string): string[];
    create?: { argv: string[]; parse(stdout: string): string | null };
    parseSessionId?(stdout: string): string | null;
  };
  /** A cheap, free command that says whether the tool is signed in. Run by doctor. */
  signIn?: {
    argv: string[];
    /** The tool's own interactive sign-in command (arguments after the program); the settings page opens it in a terminal. */
    login: string[];
    /** `unknown: true` means the probe gave no usable answer; `message` is then a short reason. */
    parse(stdout: string, exitCode: number | null): { ok: boolean; message: string; unknown?: boolean };
  };
};

const model = (task: AgentTask, rc: RoleConfig): string[] => {
  const m = task.model ?? rc.model;
  return m ? ["--model", m] : [];
};

/** The role's key, copied from the variable api_key_env names, under the name the tool reads; nothing for a login role. */
function keyEnv(rc: RoleConfig, name: string): Record<string, string> {
  const v = rc.auth === "api_key" && rc.api_key_env ? process.env[rc.api_key_env] : undefined;
  return v ? { [name]: v } : {};
}

function jsonField(stdout: string, key: string): unknown {
  try {
    const v = JSON.parse(stdout) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>)[key] : undefined;
  } catch {
    return undefined;
  }
}

/** Why a sign-in probe told us nothing. */
function probeReason(stdout: string, code: number | null): string {
  if (code === null) return "the check could not run";
  if (code !== 0) return `the check exited with code ${code}`;
  return stdout.trim() ? "the check printed something unreadable" : "the check printed nothing";
}

/** The four token counts from a JSON reply's `usage` object, under the tool's own key names; null without one. */
function usageFrom(stdout: string, keys: { input: string; cacheWrite: string; cacheRead: string; output: string }): Usage | null {
  const u = jsonField(stdout, "usage");
  if (!u || typeof u !== "object") return null;
  const n = (k: string) => (typeof (u as Record<string, unknown>)[k] === "number" ? ((u as Record<string, unknown>)[k] as number) : null);
  return { input: n(keys.input), cacheWrite: n(keys.cacheWrite), cacheRead: n(keys.cacheRead), output: n(keys.output) };
}

/** The `result` text of a JSON reply that says `is_error: true`; null for anything else. */
function errorResult(stdout: string): string | null {
  if (jsonField(stdout, "is_error") !== true) return null;
  const r = jsonField(stdout, "result");
  return typeof r === "string" && r.trim() ? r.trim() : null;
}

// claude 2.1.148: -p, --output-format, --append-system-prompt, --allowedTools,
// --permission-mode acceptEdits and --model all appear in `claude --help`.
const claudeCode: Preset = {
  bin: "claude",
  checkedOutsideRepo: true,
  verified: true,
  readOnly: true,
  // `claude --help` lists --tools <tools...>, and "" disables all tools. Checked on a machine (2.1.148, Dec 12): a
  // `-p --output-format json --tools ""` call still returns its answer in `result`.
  canDisableTools: true,
  promptVia: "stdin",
  rulesVia: "flag",
  argv: (task, rc) => [
    "-p",
    "--output-format", "json",
    // On an API key claude runs bare: the user's plugins, hooks, MCP servers and memory aren't loaded, and it no longer
    // finds the project's CLAUDE.md on its own, so --add-dir names the folder it runs in (claude --help, 2.1.148).
    // --add-dir takes several folders, so it could swallow a positional from extra_args; the prompt goes on stdin, so none follows today.
    ...(rc.auth === "api_key" ? ["--bare", "--add-dir", task.cwd] : []),
    ...(task.systemText ? ["--append-system-prompt", task.systemText] : []),
    ...model(task, rc),
    // claude stops itself near this figure (claude --help, 2.1.148: --max-budget-usd, only with --print); a cent at least,
    // as 0.00 would mean none. It checks the budget after each turn, so a call can go over by one turn. Checked on a
    // machine (2.1.148, Haiku, Dec 12): at 0.0001 claude exited 1 with `{"subtype":"error_max_budget_usd","is_error":true,
    // "result":null,...,"total_cost_usd":0.1347}`, the whole first turn.
    ...(task.budgetUsd !== undefined && rc.auth === "api_key" ? ["--max-budget-usd", Math.max(0.01, task.budgetUsd).toFixed(2)] : []),
    ...(task.mode === "read_only" && task.noTools
      ? // --tools covers only the built-in set; --strict-mcp-config with no --mcp-config also leaves out the user's and
        // the project's MCP servers, so the call has no tools at all and pays for no tool schemas (claude --help, 2.1.148)
        ["--tools", "", "--strict-mcp-config"]
      : task.mode === "read_only"
      ? [
          // --allowedTools only pre-approves; user settings can widen it, and git's --output flag
          // can write files. So: no Bash at all, and an explicit deny list. The diff arrives in the prompt.
          // In a workspace run the reads are limited to the working folder (see scope.ts); Grep and Glob
          // are not listed: they need no approval inside the working directory, and the permissions page only promises best-effort Read-rule coverage of them elsewhere.
          ...(task.readRoots
            ? task.readRoots.rules.length ? ["--allowedTools", task.readRoots.rules.join(",")] : []
            : ["--allowedTools", "Read,Grep,Glob"]),
          "--disallowedTools", "Edit,Write,MultiEdit,NotebookEdit,Bash",
        ]
      : [
          "--permission-mode", "acceptEdits",
          // Same read scope in a workspace run; nothing widens, and no --add-dir.
          ...(task.readRoots?.rules.length ? ["--allowedTools", task.readRoots.rules.join(",")] : []),
        ]),
  ],
  // Checked on a machine (2.1.148, Haiku, Dec 12): `total_cost_usd` and `usage` are for that call alone, a resumed call
  // included (a first call $0.132, its resume $0.166, which was its own 132k cache-write tokens), so no running total is
  // subtracted. A resumed call writes the conversation to the cache rather than reading it back.
  parseCost: (s) => {
    const v = jsonField(s, "total_cost_usd");
    return typeof v === "number" ? v : null;
  },
  parseUsage: (s) => usageFrom(s, { input: "input_tokens", cacheWrite: "cache_creation_input_tokens", cacheRead: "cache_read_input_tokens", output: "output_tokens" }),
  parseOutput: (s) => {
    const v = jsonField(s, "result");
    return typeof v === "string" ? v : null;
  },
  parseFailure: errorResult,
  parseLimit: parseClaudeLimit,
  parseBudgetStop: (s) => jsonField(s, "subtype") === "error_max_budget_usd",
  keyVar: "ANTHROPIC_API_KEY",
  env: (rc) => keyEnv(rc, "ANTHROPIC_API_KEY"),
  // claude 2.1.148: `claude --help` lists --session-id <uuid>, -r/--resume [value] and --fork-session ("When resuming,
  // create a new session ID"). A real `-p --output-format json` reply carries `session_id`, which is the new id of a fork;
  // a resumed call's reply carries it too (checked on a machine, Dec 12).
  sessions: {
    start: (id) => ["--session-id", id],
    resume: (id) => ["--resume", id],
    fork: (from) => ["--resume", from, "--fork-session"],
    parseSessionId: (s) => {
      const v = jsonField(s, "session_id");
      return typeof v === "string" && v ? v : null;
    },
  },
  // One token: --mcp-config is variadic, so a separate path would swallow a following extra_args value.
  // MCP calls are denied under -p unless allowed; the server-level rule allows every tool of the helper.
  helperArgs: (path) => [`--mcp-config=${path}`, "--allowedTools=mcp__pairloop-helper"],
  // `claude --help` lists --append-system-prompt-file.
  rulesFileFlag: "--append-system-prompt-file",
  // `claude --help` documents the aliases 'sonnet' and 'opus' (and full names such as claude-sonnet-4-5); there is no
  // command that lists models. 'haiku' isn't in the help text: it is assumed to work the same way, as it does today.
  models: {
    builtin: [
      { id: "opus", label: "Opus (latest)" },
      { id: "sonnet", label: "Sonnet (latest)" },
      { id: "haiku", label: "Haiku (latest)" },
    ],
  },
  // `claude auth status` prints {"loggedIn": false, ...} and costs nothing.
  signIn: {
    argv: ["auth", "status"],
    login: ["auth", "login"],
    parse: (s, code) => {
      const v = jsonField(s, "loggedIn");
      if (typeof v === "boolean") return { ok: v, message: "claude is not signed in; run: claude auth login" };
      return { ok: false, unknown: true, message: probeReason(s, code) };
    },
  },
};

// flags from docs, not checked on a machine
const codex: Preset = {
  bin: "codex",
  verified: false,
  readOnly: true,
  promptVia: "stdin",
  rulesVia: "prompt",
  argv: (task, rc) => [
    "exec",
    "--sandbox", task.mode === "read_only" ? "read-only" : "workspace-write",
    // A workspace run's working folder is not a git repo, and codex exec refuses to start outside one without this
    // flag. From codex's docs; not checked on a machine (codex isn't installed where this was written).
    ...(task.members ? ["--skip-git-repo-check"] : []),
    ...model(task, rc),
    "-",
  ],
  // TODO: codex may have a command that lists its models; it isn't installed where this was written, so its output
  // format is unknown and no list is guessed. Until then the settings page offers a text box.
};

/** `id - Label` lines, as `cursor-agent --list-models` prints them; anything else (a header, a tip) is skipped. */
export function parseDashList(stdout: string): ModelEntry[] {
  const out: ModelEntry[] = [];
  for (const line of stdout.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").split(/\r?\n/)) {
    const m = /^\s*(\S+) - (.+?)\s*$/.exec(line);
    if (m && !out.some((x) => x.id === m[1])) out.push({ id: m[1]!, label: m[2]! });
  }
  return out;
}

// cursor-agent 2026.04.17-787b533: -p, --output-format, --force, --model, --mode and --trust
// appear in `cursor-agent --help` (and in 2026.12.14-b001b4d, which adds stream-json to --output-format). Its help says -p has write and shell access, so read-only
// runs use --mode ask, which its help also calls read-only. Not --mode plan: there the agent
// writes its plan with its own plan tool, and with -p the JSON result holds only the line it
// said before that (a planner's 15k-token plan came back as 600 characters of narration, and
// a small "answer with ## Goal, ## Steps" prompt as 91), so no plan or findings ever arrived.
// --trust skips the workspace prompt in headless mode. Output is stream-json, so the progress line can say what the
// agent is doing (reading a file, running a command) during a long call; only its last line, the same result object
// `--output-format json` prints, is kept for the parsers (see cursor-stream.ts).
const cursorAgent: Preset = {
  bin: "cursor-agent",
  verified: true,
  readOnly: true,
  promptVia: "argv",
  rulesVia: "prompt",
  argv: (task, rc, prompt) => [
    "-p",
    "--output-format", "stream-json",
    "--trust",
    ...(task.mode === "read_only" ? ["--mode", "ask"] : ["--force"]),
    ...model(task, rc),
    prompt,
  ],
  // Reads `result` from the JSON if it is there; otherwise the raw stdout is used as output.
  parseOutput: (s) => {
    const v = jsonField(s, "result");
    return typeof v === "string" ? v : null;
  },
  parseFailure: errorResult,
  parseLimit: parseCursorLimit,
  streamLine: cursorStreamLine,
  keyVar: "CURSOR_API_KEY",
  env: (rc) => keyEnv(rc, "CURSOR_API_KEY"),
  // Checked on a machine (Dec 12): the JSON reply carries `usage` with inputTokens, outputTokens, cacheReadTokens and
  // cacheWriteTokens, and no cost. If inputTokens already counts the cached tokens, Cursor's input is overcounted.
  parseUsage: (s) => usageFrom(s, { input: "inputTokens", cacheWrite: "cacheWriteTokens", cacheRead: "cacheReadTokens", output: "outputTokens" }),
  // cursor-agent 2026.04.17-787b533: `--help` lists `create-chat` ("Create a new empty chat and return its ID") and
  // `--resume [chatId]`. `cursor-agent create-chat` makes no model call and prints just the id on one line, e.g.
  // 6e0b6868-4fe5-4125-9680-707af638f135. There is no fork. Checked on a machine (Dec 12): `--resume` on a fresh
  // create-chat id works, and the reply carries `session_id`. `--resume` with an id cursor doesn't know silently starts
  // an empty chat under that id (exit 0, no error), so a chat that is gone can't be told apart and never falls back.
  sessions: {
    create: { argv: ["create-chat"], parse: (s) => s.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? null },
    start: (id) => ["--resume", id],
    resume: (id) => ["--resume", id],
  },
  // `cursor-agent --list-models` prints "Available models", a blank line, then one `id - Label` line per model,
  // starting with `auto - Auto (default)`. Free; checked on a machine.
  models: { argv: ["--list-models"], parse: parseDashList },
  // `cursor-agent status` prints "Not logged in" when signed out.
  signIn: {
    argv: ["status"],
    login: ["login"],
    parse: (s, code) => {
      if (/not logged in/i.test(s)) return { ok: false, message: "cursor-agent is not signed in; run: cursor-agent login" };
      if (code === 0 && s.trim()) return { ok: true, message: "signed in" };
      return { ok: false, unknown: true, message: probeReason(s, code) };
    },
  },
};

// flags from docs, not checked on a machine
const grok: Preset = {
  bin: "grok",
  verified: false,
  readOnly: false,
  promptVia: "argv",
  rulesVia: "prompt",
  argv: (task, rc, prompt) => [
    "-p",
    "--output-format", "json",
    ...(task.mode === "edit" ? ["--force"] : []),
    ...model(task, rc),
    prompt,
  ],
};

// flags from docs, not checked on a machine
const gemini: Preset = {
  bin: "gemini",
  verified: false,
  readOnly: false,
  promptVia: "argv",
  rulesVia: "prompt",
  argv: (task, rc, prompt) => [
    "-p", prompt,
    ...model(task, rc),
    ...(task.mode === "edit" ? ["--yolo"] : []),
  ],
};

// flags from docs, not checked on a machine
// Antigravity CLI replaced Gemini CLI on 2026-06-18. It needs credentials cached from an earlier
// interactive login. When it can't get an approval it denies the step and still exits 0, so the
// no-output and no-change checks are what catch a failed run.
const agy: Preset = {
  bin: "agy",
  verified: false,
  readOnly: false,
  promptVia: "argv",
  rulesVia: "prompt",
  ignoresModel: true,
  mayRefuseEdits: true,
  argv: (_task, _rc, prompt) => ["-p", prompt, "--output-format", "json"],
};

// flags from docs, not checked on a machine
// readOnly is false: config validation rejects it for planner and reviewer.
const aider: Preset = {
  bin: "aider",
  checkedOutsideRepo: true,
  verified: false,
  readOnly: false,
  promptVia: "argv",
  rulesVia: "prompt",
  argv: (task, rc) => [
    "--message-file", task.promptFile,
    "--yes-always",
    "--no-auto-commits",
    "--no-dirty-commits",
    "--no-gitignore",
    ...model(task, rc),
    // aider gets no Basic auth: the user and password never go into its argv
    ...(rc.endpoint ? ["--openai-api-base", stripUserinfo(rc.endpoint)] : []),
    // A workspace run's working folder is no repo and holds only the member trees: aider must not look for or make
    // a repo there, and its history files go to the run folder instead of beside the members.
    // Flag names from aider's options page (aider.chat/docs/config/options.html), not checked on a machine.
    ...(task.members
      ? [
          "--no-git",
          "--chat-history-file", join(task.runDir, "aider.chat.history.md"),
          "--input-history-file", join(task.runDir, "aider.input.history"),
        ]
      : []),
  ],
  env: (rc) => {
    const v = rc.api_key_env ? process.env[rc.api_key_env] : undefined;
    const out: Record<string, string> = {};
    if (v) out.OPENAI_API_KEY = v;
    return out;
  },
};

// flags from docs, not checked on a machine
const opencode: Preset = {
  bin: "opencode",
  verified: false,
  readOnly: false,
  promptVia: "argv",
  rulesVia: "prompt",
  argv: (task, rc, prompt) => ["run", ...model(task, rc), prompt],
};

export const PRESETS: Readonly<Record<string, Preset>> = Object.freeze({
  "claude-code": claudeCode,
  codex,
  "cursor-agent": cursorAgent,
  grok,
  gemini,
  agy,
  aider,
  opencode,
});

export const PRESET_NAMES: readonly string[] = Object.freeze(Object.keys(PRESETS));
