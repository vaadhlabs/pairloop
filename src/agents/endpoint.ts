import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { RoleConfig } from "../config/schema.js";
import { visibleFiles } from "../git/git.js";
import type { Agent, AgentResult, AgentTask } from "./types.js";
import { splitUserinfo } from "../detect/detect.js";
import { applyFileBlocks, parseFileBlocks } from "./editor.js";
import { splitMemberPath } from "../run/members.js";
import { FILE_CAP, NOT_A_MEMBER, readMemberFiles, readVisibleFiles, TOTAL_CAP } from "./visible.js";

export { FILE_CAP, TOTAL_CAP };

/** Length of the "allowed files" section header and trailing newline around the parts. */
const PAD = "\n\n---\nThe allowed files as they are now:\n\n".length + 1;
/** The allowed files' current text for an edit prompt, with the section header around them. */
async function currentFiles(
  root: string,
  paths: string[],
  used: number,
  members?: AgentTask["members"],
): Promise<{ text: string; refuse: Map<string, string>; writable: string[] }> {
  // `used` is the base prompt; the section header and the fixed help text count too.
  const budget = used + PAD + EDIT_HELP([]).length;
  const r = members ? await readMemberFiles(members, paths, budget) : await readVisibleFiles(root, paths, budget);
  return { text: `\n\n---\nThe allowed files as they are now:\n\n${r.slots.join("\n\n")}\n`, refuse: r.refuse, writable: r.writable };
}

/** Most project paths listed for an endpoint planner. */
export const LIST_CAP = 2_000;

type EndpointConfig = RoleConfig & { endpoint: string; model: string };

const EDIT_HELP = (paths: string[]) => `

---
Editing instructions. You cannot run tools; reply with whole files.
For each file you change or create, write a block in exactly this format:

=== FILE: <path> ===
<the full new content of the file>
=== END FILE ===

Each block replaces the whole file, so include the entire file, not a diff.
Only these paths may be written:
${paths.join("\n")}

Anything outside the blocks is ignored.
`;

/** The first line of why git couldn't list a folder's files: git's own error when it gave one. */
function listFailure(e: unknown): string {
  const stderr = (e as { stderr?: unknown }).stderr;
  const text = typeof stderr === "string" && stderr.trim() ? stderr : e instanceof Error ? e.message : String(e);
  return text.trim().split("\n")[0]!;
}

/**
 * The project's file list for a planner that can't look around itself. In a workspace run (`members`), every
 * member's visible files with the member's name in front, and nothing else in the working folder. When git can't
 * list the files the planner is told so in one line, with git's reason, rather than left to plan blind.
 */
export async function fileList(root: string, members?: AgentTask["members"]): Promise<string> {
  if (members) return memberFileList(members);
  let set: Set<string>;
  try {
    set = await visibleFiles(root);
  } catch (e) {
    return `\n\n---\nFile list unavailable: ${listFailure(e)}\n`;
  }
  const files = [...set].sort();
  const shown = files.slice(0, LIST_CAP);
  const note = files.length > LIST_CAP
    ? ` (showing ${LIST_CAP.toLocaleString("en-US")} of ${files.length.toLocaleString("en-US")}; the rest are left out)`
    : "";
  return `\n\n---\nFiles in the project${note}:\n${shown.join("\n")}\n`;
}

/**
 * Every member's files under one LIST_CAP, shared fairly: a member with fewer files than its share leaves the rest
 * to the others, and the note names each member whose list was cut.
 */
async function memberFileList(members: NonNullable<AgentTask["members"]>): Promise<string> {
  const lists: Array<{ name: string; files: string[] }> = [];
  const failed: string[] = [];
  for (const m of members) {
    try {
      lists.push({ name: m.name, files: [...(await visibleFiles(m.tree))].sort() });
    } catch (e) {
      failed.push(`File list of ${m.name} unavailable: ${listFailure(e)}`);
    }
  }
  const unavailable = failed.length ? `\n\n---\n${failed.join("\n")}\n` : "";
  const total = lists.reduce((n, l) => n + l.files.length, 0);
  if (total === 0) return unavailable;
  const room = new Map<string, number>();
  let left = LIST_CAP;
  // smallest lists first: each takes what it needs up to an equal share of what is left
  const bySize = [...lists].sort((a, b) => a.files.length - b.files.length);
  bySize.forEach((l, i) => {
    const take = Math.min(l.files.length, Math.floor(left / (bySize.length - i)));
    room.set(l.name, take);
    left -= take;
  });
  const shown = lists.flatMap((l) => l.files.slice(0, room.get(l.name)).map((f) => `${l.name}/${f}`));
  const cut = lists.filter((l) => room.get(l.name)! < l.files.length).map((l) => l.name);
  const note = cut.length
    ? ` (showing ${shown.length.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}; the rest of ${cut.join(", ")} ${cut.length > 1 ? "are" : "is"} left out)`
    : "";
  return `\n\n---\nFiles in the workspace's repos${note}:\n${shown.join("\n")}\n${unavailable}`;
}

/** Fragments shorter than this are left alone: hiding every "p" in a message hides nothing and garbles the rest. */
const MIN_FRAGMENT = 4;

/**
 * Text with every secret replaced, longest first so a secret that contains another is hidden whole. Secrets are
 * always replaced; fragments (other spellings and pieces of a password) only when at least MIN_FRAGMENT long.
 */
export function scrub(text: string, secrets: string[], fragments: string[] = []): string {
  const all = [...secrets.filter(Boolean), ...fragments.filter((f) => f.length >= MIN_FRAGMENT)];
  let out = text;
  for (const x of all.sort((a, b) => b.length - a.length)) out = out.split(x).join("[redacted]");
  return out;
}

/**
 * The auth headers for an endpoint, shared by the run and doctor's probe so the probe tests what a run sends.
 * `openai` has one authorization header, so a key replaces Basic auth from the address; `anthropic` sends the key
 * as x-api-key and keeps Basic in authorization.
 */
export function authHeaders(api: "openai" | "anthropic" | undefined, key: string, basic: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (api === "anthropic") {
    if (key) headers["x-api-key"] = key;
    headers["anthropic-version"] = "2023-06-01";
    if (basic) headers.authorization = basic;
  } else if (key) headers.authorization = `Bearer ${key}`;
  else if (basic) headers.authorization = basic;
  return headers;
}

export type ChatResult =
  | { ok: true; text: string }
  | { ok: false; error: string; stderr?: string; timedOut?: boolean };

/**
 * One chat request to an endpoint in either API shape, with the key (already read from its variable) sent as
 * the API expects and `user:pass@` in the address sent as Basic auth. Errors come back scrubbed of the key,
 * the password and the user name; nothing here throws for a failed request.
 */
export async function chat(
  rc: { endpoint: string; api?: "openai" | "anthropic" },
  key: string,
  model: string,
  system: string | undefined,
  user: string,
  opts: { timeoutMs: number; signal?: AbortSignal },
): Promise<ChatResult> {
  // user:pass@host sends Basic auth; the userinfo is cut from the URL so it is never fetched, logged or echoed
  const { clean, basic, secrets, fragments } = splitUserinfo(rc.endpoint);
  const base = clean.replace(/\/+$/, "");
  const anthropic = rc.api === "anthropic";
  const url = anthropic ? `${base}/messages` : `${base}/chat/completions`;
  const headers: Record<string, string> = { "content-type": "application/json", ...authHeaders(rc.api, key, basic) };
  const body = anthropic
    ? { model, max_tokens: 16000, ...(system ? { system } : {}), messages: [{ role: "user", content: user }] }
    : { model, messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }] };
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  try {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal });
    const raw = await res.text();
    if (!res.ok) {
      // an error body can echo the key back; it never leaves here
      const shown = scrub(raw, [key, ...secrets], fragments);
      return { ok: false, error: `HTTP ${res.status}: ${shown.slice(0, 300)}`, stderr: shown };
    }
    return { ok: true, text: extractText(JSON.parse(raw), anthropic) };
  } catch (e) {
    if (timeout.aborted) return { ok: false, error: `timed out after ${opts.timeoutMs} ms`, timedOut: true };
    if (opts.signal?.aborted) return { ok: false, error: "aborted" };
    return { ok: false, error: `request failed: ${scrub((e as Error).message, [key, ...secrets], fragments)}` };
  }
}

export class EndpointAgent implements Agent {
  name = "endpoint";
  constructor(private rc: EndpointConfig) {}

  async run(task: AgentTask): Promise<AgentResult> {
    const start = Date.now();
    const fail = (error: string, extra: Partial<AgentResult> = {}): AgentResult => ({
      ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: Date.now() - start, error, ...extra,
    });
    const { rc } = this;
    const edit = task.mode === "edit";
    if (edit && !task.allowedPaths?.length) return fail("no allowed paths for edit");

    let key = "";
    if (rc.api_key_env) {
      key = process.env[rc.api_key_env] ?? "";
      if (!key) return fail(`environment variable ${rc.api_key_env} is not set`);
    }

    let prompt = await readFile(task.promptFile, "utf8");
    let refuse = new Map<string, string>();
    let allowed = task.allowedPaths ?? [];
    if (edit) {
      // Without git's answer we can't tell which files are ignored, so nothing is shown.
      const cur = await currentFiles(task.cwd, task.allowedPaths!, prompt.length, task.members).catch((e: Error) => e);
      if (cur instanceof Error) return fail(`can't tell which files git ignores: ${cur.message}`);
      refuse = cur.refuse;
      // in a workspace run only what a member showed may be written; anything else is named with its reason
      if (task.members) allowed = [...cur.writable, ...cur.refuse.keys()];
      prompt += cur.text + EDIT_HELP(cur.writable);
    } else if (task.role === "planner") prompt += await fileList(task.cwd, task.members);
    const sent = await chat(rc, key, task.model ?? rc.model, task.systemText, prompt, { timeoutMs: task.timeoutMs, signal: task.signal });
    if (!sent.ok) return fail(sent.error, { ...(sent.stderr ? { stderr: sent.stderr } : {}), ...(sent.timedOut ? { timedOut: true } : {}) });
    const text = sent.text;

    const done = (r: Partial<AgentResult>): AgentResult => ({
      ok: true, exitCode: null, timedOut: false, stdout: text, stderr: "", durationMs: Date.now() - start, ...r,
    });
    if (!edit) {
      if (!text.trim()) return fail("empty reply from endpoint", { stdout: text });
      if (task.outputFile) {
        await mkdir(dirname(task.outputFile), { recursive: true });
        await writeFile(task.outputFile, text);
      }
      return done({});
    }
    let blocks = parseFileBlocks(text);
    const outside: Array<{ path: string; reason: string }> = [];
    if (task.members) {
      // a block for a path in no member is refused in the helper's words, before any other check
      const members = task.members;
      outside.push(...blocks.filter((b) => !splitMemberPath(members, b.path)).map((b) => ({ path: b.path, reason: NOT_A_MEMBER })));
      blocks = blocks.filter((b) => splitMemberPath(members, b.path));
    }
    const applied = await applyFileBlocks(task.cwd, blocks, allowed, refuse);
    const written = applied.written;
    const rejected = [...outside, ...applied.rejected];
    const rejectedNote = rejected.length ? `rejected: ${rejected.map((r) => `${r.path} (${r.reason})`).join("; ")}` : undefined;
    if (!written.length) return fail(rejectedNote ?? "no file blocks in reply", { stdout: text });
    return done({ error: rejectedNote });
  }
}

function extractText(json: any, anthropic: boolean): string {
  if (anthropic) {
    const blocks: unknown[] = Array.isArray(json?.content) ? json.content : [];
    return blocks.map((b: any) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
  }
  const c = json?.choices?.[0]?.message?.content;
  return typeof c === "string" ? c : "";
}
