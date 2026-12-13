import { mkdir, readFile, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { dirname } from "node:path";
import type { RoleConfig } from "../config/schema.js";
import { visibleFiles } from "../git/git.js";
import type { Agent, AgentResult, AgentTask } from "./types.js";
import { splitUserinfo } from "../detect/detect.js";
import { seconds } from "../util/time.js";
import { addUsage, type Usage } from "../cost/usage.js";
import { applyBlocks, isEdit, parseBlocks, type Block, type Rejected } from "./editor.js";
import { quirksFor, type Quirks } from "./quirks.js";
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
Editing instructions. You cannot run tools; reply with blocks that change the files.

To change a file that already exists, write an EDIT block:

=== EDIT: <path> ===
<<<<<<< SEARCH
<lines copied exactly from the current file>
=======
<the lines that replace them>
>>>>>>> REPLACE
=== END EDIT ===

- SEARCH must copy the current lines exactly, indentation included, with just enough lines around the change to
  match one place in the file (usually 2 to 5).
- Close every pair with >>>>>>> REPLACE (the same number of > as the < that opened it), then end the block with === END EDIT ===.
- One EDIT block may hold several SEARCH/REPLACE pairs; they apply in order. Each SEARCH must match the file as the
  pairs before it have changed it. Keep each pair small.
- An empty REPLACE deletes the lines.
- Never write out parts of the file you are not changing, except inside a SEARCH.
- The three marker lines of a pair use 7 characters by default. If the text you search or replace contains a line
  of 7 or more <, = or > characters, use a longer run than any in that text, the same length in all three lines:
  <<<<<<<< SEARCH, ========, >>>>>>>> REPLACE.
- If a file's text is mostly such marker lines, prefer a FILE block.

To create a new file, or to rewrite a file almost completely, write a FILE block with the whole content:

=== FILE: <path> ===
<the full content of the file>
=== END FILE ===

If any block can't be applied, nothing is written.
Only these paths may be written:
${paths.join("\n")}

Anything outside the blocks is ignored.
`;

/** A rejected block as one line, with the first line of its SEARCH, as the model sent it, when it has one. */
const rejectedLine = (r: Rejected) => `- ${r.path}: ${r.reason}${r.search ? ` (SEARCH starting ${JSON.stringify(r.search.slice(0, 120))})` : ""}`;

/**
 * The follow-up after an answer whose blocks couldn't all be applied: its block headers (not their text, which the
 * model has), exactly what failed, and the ask to send every block again.
 */
function retryNote(blocks: Block[], rejected: Rejected[]): string {
  const headers = blocks.map((b) => (isEdit(b) ? `=== EDIT: ${b.path} ===` : `=== FILE: ${b.path} ===`));
  return [
    "",
    "",
    "---",
    "Your previous answer had these blocks:",
    ...headers,
    "",
    "None of them were written, because:",
    ...rejected.map(rejectedLine),
    "",
    "Send the corrected blocks again; blocks that were fine must be sent again too.",
    "",
  ].join("\n");
}

/** The follow-up after an answer with no blocks at all. */
const NO_BLOCKS_NOTE = [
  "",
  "",
  "---",
  "Nothing in your previous answer was written: no blocks found; markers must start at the beginning of a line.",
  "",
  "Send the blocks again.",
  "",
].join("\n");

/** An answer that tries to call a tool or read a file: the shapes models are trained to emit for one. */
const TOOL_CALL = /<tool_call>|<function=|"tool_calls"|"function_call"\s*:|\{\s*"name"\s*:\s*"[^"]*"\s*,\s*"(?:arguments|parameters)"\s*:/;

/** The follow-up after an answer with no blocks that tried to call a tool instead. */
const TOOL_CALL_NOTE = [
  "",
  "",
  "---",
  "Nothing in your previous answer was written: it tried to call a tool.",
  "",
  "You can't call tools or read more files here. Everything you may see is in the prompt above; if something you need isn't there, make the best change you can with what you have, and say what you couldn't check in a line before the blocks. Answer with FILE or EDIT blocks now.",
  "",
].join("\n");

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
  | { ok: true; text: string; truncated?: true; usage?: Usage }
  | { ok: false; error: string; stderr?: string; timedOut?: boolean; usage?: Usage; limit?: { message: string; resetsAt: string } };

/** The time a call reads and the wait it makes for a 429; tests pass their own so no test waits on a real clock. */
export type Clock = { now: () => number; sleep: (ms: number, signal: AbortSignal) => Promise<void> };

/** The first non-empty line of a text, capped, for a one-line error. */
function firstLine(text: string, cap = 300): string {
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? "").trim().slice(0, cap);
}

/** Why a request never got an answer, in plain words. */
export function noAnswer(e: unknown): string {
  const code = (e as { code?: unknown }).code;
  switch (code) {
    case "ECONNREFUSED":
      return "connection refused";
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "host not found";
    case "ECONNRESET":
    case "EPIPE":
      return "connection reset";
    case "ETIMEDOUT":
    case "ENETUNREACH":
    case "EHOSTUNREACH":
      return "network unreachable";
    default:
      return typeof code === "string" ? `${code}: ${(e as Error).message}` : (e as Error).message;
  }
}

/** Thrown while reading a streamed answer: the endpoint said in an event that it failed. */
class StreamError extends Error {
  constructor(public data: string, message: string) {
    super(firstLine(message));
  }
}

/**
 * The token counts in a `usage` object, in either API shape, laid over what is already known (a kind the object
 * doesn't carry keeps its old value). OpenAI-style `prompt_tokens` includes the cached part, so input is the rest.
 */
function takeUsage(u: any, anthropic: boolean, known: Usage): Usage {
  const out = { ...known };
  if (!u || typeof u !== "object") return out;
  const num = (v: unknown) => (typeof v === "number" ? v : null);
  if (anthropic) {
    if (num(u.input_tokens) !== null) out.input = u.input_tokens;
    if (num(u.cache_creation_input_tokens) !== null) out.cacheWrite = u.cache_creation_input_tokens;
    if (num(u.cache_read_input_tokens) !== null) out.cacheRead = u.cache_read_input_tokens;
    if (num(u.output_tokens) !== null) out.output = u.output_tokens;
  } else {
    const cached = num(u.prompt_tokens_details?.cached_tokens);
    if (num(u.prompt_tokens) !== null) {
      out.input = cached === null ? u.prompt_tokens : Math.max(0, u.prompt_tokens - cached);
      out.cacheRead = cached;
    }
    if (num(u.completion_tokens) !== null) out.output = u.completion_tokens;
  }
  return out;
}

/** What an answer came to: its text, whether it ended as the API says an answer ends, whether the output limit cut it. */
type Answer = { text: string; finished: boolean; truncated: boolean; usage?: Usage };

/**
 * Reads server-sent events in either API shape, fed in pieces as they arrive: OpenAI-style `data: {...}` chunks
 * (`choices[0].delta.content`, finished by a `finish_reason` or `data: [DONE]`) and Anthropic-style events
 * (`content_block_delta` with `delta.text`, finished by `message_stop`). An answer the output limit cut
 * (`finish_reason: "length"`, `stop_reason: "max_tokens"`) is marked truncated. An `error` event throws StreamError.
 */
class EventReader {
  readonly answer: Answer = { text: "", finished: false, truncated: false };
  private pending = "";
  /** Characters the model has written, its reasoning included: the estimate when the server sends no usage. */
  private chars = 0;
  /** Output tokens as the server counted them, once it says. */
  private usage: number | null = null;
  private reported = -1;
  /** Every token kind the stream has said so far; a kind it never said stays null. */
  readonly counted: Usage = { input: null, cacheWrite: null, cacheRead: null, output: null };

  constructor(private onTokens?: (tokens: number, approx: boolean) => void, private reasoningFields: string[] = quirksFor("").reasoningFields) {}

  /** Tells onTokens the count so far when it has moved: the server's own when it sent one, else characters / 4. */
  private report(): void {
    if (!this.onTokens) return;
    const n = this.usage ?? Math.ceil(this.chars / 4);
    if (n === this.reported) return;
    this.reported = n;
    this.onTokens(n, this.usage === null);
  }

  /** Takes the next piece of the stream; true once the answer has ended. */
  feed(chunk: string): boolean {
    this.pending += chunk;
    const blocks = this.pending.split(/\r?\n\r?\n/);
    this.pending = blocks.pop()!;
    const ended = blocks.some((b) => this.event(b));
    this.report();
    return ended;
  }

  /** The stream closed: reads what is left. */
  end(): Answer {
    if (this.pending.trim()) this.event(this.pending);
    this.pending = "";
    this.report();
    return this.answer;
  }

  private event(block: string): boolean {
    const a = this.answer;
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).replace(/^ /, ""))
      .join("\n");
    if (!data) return false;
    if (data.trim() === "[DONE]") return (a.finished = true);
    let json: any;
    try {
      json = JSON.parse(data);
    } catch {
      return false; // not ours to read; a stray line never ends the answer
    }
    if (json?.type === "error" || json?.error) {
      const err = json.error;
      throw new StreamError(data, typeof err?.message === "string" ? err.message : typeof err === "string" ? err : data);
    }
    if (json?.type === "message_stop") return (a.finished = true);
    // message_start carries the input side, message_delta the output total (and sometimes the input side again)
    if (json?.type === "message_start") Object.assign(this.counted, takeUsage(json.message?.usage, true, this.counted));
    if (json?.type === "message_delta") Object.assign(this.counted, takeUsage(json.usage, true, this.counted));
    if (json?.usage && json.type !== "message_start" && json.type !== "message_delta") Object.assign(this.counted, takeUsage(json.usage, false, this.counted));
    if (json?.type === "message_delta" && json.delta?.stop_reason === "max_tokens") a.truncated = true;
    // message_start's count is the answer's first token only; message_delta carries the total
    if (json?.type === "message_delta" && typeof json.usage?.output_tokens === "number") this.usage = json.usage.output_tokens;
    if (typeof json?.usage?.completion_tokens === "number" && json.usage.completion_tokens > 0) this.usage = json.usage.completion_tokens;
    if (json?.type === "content_block_delta") {
      if (typeof json.delta?.text === "string") a.text += json.delta.text;
      // thinking is written too; without it a reasoning model looks idle for minutes
      for (const k of ["text", "thinking"]) if (typeof json.delta?.[k] === "string") this.chars += json.delta[k].length;
    }
    const choice = json?.choices?.[0];
    if (typeof choice?.delta?.content === "string") a.text += choice.delta.content;
    for (const k of ["content", ...this.reasoningFields]) if (typeof choice?.delta?.[k] === "string") this.chars += choice.delta[k].length;
    if (choice?.finish_reason) {
      a.finished = true;
      if (choice.finish_reason === "length") a.truncated = true;
    }
    return false; // a finish_reason comes before [DONE]; keep reading to the end of the stream
  }
}

async function readEvents(res: IncomingMessage, onTokens: ((tokens: number, approx: boolean) => void) | undefined, reasoningFields: string[]): Promise<Answer> {
  const reader = new EventReader(onTokens, reasoningFields);
  res.setEncoding("utf8");
  for await (const chunk of res as AsyncIterable<string>) if (reader.feed(chunk)) return withUsage(reader);
  reader.end();
  return withUsage(reader);
}

function withUsage(reader: EventReader): Answer {
  return { ...reader.answer, usage: reader.counted };
}

async function readAll(res: IncomingMessage): Promise<string> {
  res.setEncoding("utf8");
  let out = "";
  for await (const chunk of res as AsyncIterable<string>) out += chunk;
  return out;
}

/**
 * POSTs with node:http(s), not fetch. Node's fetch (undici) gives up when no response headers arrive within 300 s,
 * and a local model server that doesn't stream sends none until it has finished; node:http has no such limit, so the
 * only time limits are the role's timeout and the caller's signal. `agent: false` keeps the request off the shared
 * keep-alive agent and its socket timeout.
 */
function post(address: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { method: "POST", headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, signal, agent: false }, resolve);
    req.on("error", reject);
    req.end(body);
  });
}

/** Milliseconds a `Retry-After` header asks for (seconds, or an HTTP date); null when it is missing or unreadable. */
export function retryAfter(value: string | string[] | undefined, now = Date.now()): number | null {
  const v = (Array.isArray(value) ? value[0] : value)?.trim();
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000);
  const at = Date.parse(v);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

/** Waits `ms`, ending early (by throwing the signal's reason) if the signal aborts. */
export function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** What a provider said about a refusal: the `message` of its JSON error, else the body's first line. */
function providerMessage(body: string): string {
  try {
    const j = JSON.parse(body);
    const m = j?.error?.message ?? j?.message ?? (typeof j?.error === "string" ? j.error : undefined);
    if (typeof m === "string" && m.trim()) return firstLine(m);
  } catch {
    // not JSON: the text itself
  }
  return firstLine(body) || "no message";
}

/**
 * The output limit as an OpenAI-style server takes it. Hosted OpenAI (api.openai.com) gets `max_completion_tokens`:
 * its newer models refuse `max_tokens`. Every other server gets `max_tokens`, which local servers and proxies
 * understand; sending both could be refused by a strict one.
 */
export function outputLimit(endpoint: string, n: number): { max_tokens: number } | { max_completion_tokens: number } {
  let host = "";
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    // not a URL: treated as any other server
  }
  return host === "api.openai.com" ? { max_completion_tokens: n } : { max_tokens: n };
}

/**
 * One chat request to an endpoint in either API shape, with the key (already read from its variable) sent as
 * the API expects and `user:pass@` in the address sent as Basic auth. The answer is asked for as a stream and read
 * as it comes; a server that answers with plain JSON instead is read whole. `truncated` marks an answer the model's
 * output limit cut. Errors come back scrubbed of the key, the password and the user name (a name shorter than four
 * characters is left, as hiding it would garble the message), and say what happened in plain words; nothing here
 * throws for a failed request.
 */
export async function chat(
  rc: { endpoint: string; api?: "openai" | "anthropic" },
  key: string,
  model: string,
  system: string | undefined,
  user: string,
  opts: { timeoutMs: number; signal?: AbortSignal; onTokens?: (tokens: number, approx: boolean) => void; maxTokens?: number; quirks?: Quirks; clock?: Clock },
): Promise<ChatResult> {
  // user:pass@host sends Basic auth; the userinfo is cut from the URL so it is never fetched, logged or echoed
  const { clean, basic, secrets, fragments, names } = splitUserinfo(rc.endpoint);
  const base = clean.replace(/\/+$/, "");
  const anthropic = rc.api === "anthropic";
  const quirks = opts.quirks ?? quirksFor(base);
  const url = anthropic ? `${base}/messages` : `${base}/chat/completions`;
  const headers: Record<string, string> = { "content-type": "application/json", ...authHeaders(rc.api, key, basic) };
  const body = anthropic
    ? { model, max_tokens: opts.maxTokens ?? 16000, stream: true, ...(system ? { system: [{ type: "text", text: system, cache_control: { type: "ephemeral" } }] } : {}), messages: [{ role: "user", content: user }] }
    : {
        model, stream: true, stream_options: { include_usage: true }, ...quirks.usageRequest, ...(opts.maxTokens ? outputLimit(base, opts.maxTokens) : {}),
        messages: [...(system ? [{ role: "system", content: system }] : []), { role: "user", content: user }],
      };
  const hide = (text: string) => scrub(text, [key, ...secrets], [...fragments, ...names]);
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([timeout, opts.signal]) : timeout;
  let answered = false;
  const clock = opts.clock ?? { now: Date.now, sleep: pause };
  const started = clock.now();
  const left = () => opts.timeoutMs - (clock.now() - started);
  let waited = false;
  // every request of this call goes through here: a 429 that says when to come back, and fits in the time the call
  // has left, is waited out and asked once more (once per call, whatever else was retried); it shares the call's one timeout
  const send = async (b: object): Promise<IncomingMessage> => {
    const res = await post(url, headers, JSON.stringify(b), signal);
    if (res.statusCode !== 429 || waited) return res;
    const wait = retryAfter(res.headers["retry-after"], clock.now());
    if (wait === null || wait >= left()) return res;
    waited = true;
    await readAll(res);
    await clock.sleep(wait, signal);
    return post(url, headers, JSON.stringify(b), signal);
  };
  try {
    let res = await send(body);
    answered = true;
    let status = res.statusCode ?? 0;
    let errorBody: string | undefined;
    if ((status === 400 || status === 422) && !anthropic) {
      // a server that doesn't know stream_options (400, or 422 from a strict validator) is asked once more without it; it then sends no usage
      errorBody = await readAll(res);
      if (/stream_options|include_usage/i.test(errorBody)) {
        const { stream_options: _unused, ...plain } = body as typeof body & { stream_options?: unknown };
        res = await send(plain);
        status = res.statusCode ?? 0;
        errorBody = undefined;
      }
    } else if ((status === 400 || status === 422) && anthropic && system) {
      // a gateway that copies the Messages API but takes `system` only as a string refuses the cache_control block;
      // it is asked once more with the plain string, and its answers are then never cached
      errorBody = await readAll(res);
      if (/cache_control|system/i.test(errorBody)) {
        res = await send({ ...body, system });
        status = res.statusCode ?? 0;
        errorBody = undefined;
      }
    }
    if (status === 429) {
      const shown = hide(errorBody ?? (await readAll(res)));
      const refused = `${new URL(base).host} refused the request (429): ${providerMessage(shown)}`;
      // a wait longer than the call has left is a limit, not a failure: the run pauses until then, as for a tool's usage limit
      const wait = retryAfter(res.headers["retry-after"], clock.now());
      if (wait !== null && wait >= left()) {
        const resetsAt = new Date(clock.now() + wait).toISOString();
        const message = `${refused} (it asks to wait ${seconds(wait)} s, longer than the call has left)`;
        return { ok: false, error: message, stderr: shown, limit: { message, resetsAt } };
      }
      return { ok: false, error: refused, stderr: shown };
    }
    if (status < 200 || status >= 300) {
      // an error body can echo the key back; it never leaves here
      const shown = hide(errorBody ?? (await readAll(res)));
      const line = firstLine(shown);
      const location = status >= 300 && status < 400 && res.headers.location ? ` -> ${hide(res.headers.location)}` : "";
      return { ok: false, error: `HTTP ${status}${line ? `: ${line}` : ""}${location}`, stderr: shown };
    }
    let answer: Answer;
    if (/^text\/event-stream\b/i.test(res.headers["content-type"] ?? "")) answer = await readEvents(res, opts.onTokens, quirks.reasoningFields);
    else {
      const raw = await readAll(res);
      if (/^\s*data:/.test(raw)) {
        // an event stream sent under another content type
        const reader = new EventReader(opts.onTokens, quirks.reasoningFields);
        reader.feed(raw);
        reader.end();
        answer = withUsage(reader);
      } else {
        let json: any;
        try {
          json = JSON.parse(raw);
        } catch {
          const shown = hide(raw);
          return { ok: false, error: `the answer from ${base} is neither JSON nor an event stream: ${firstLine(shown, 200)}`, stderr: shown };
        }
        const truncated = anthropic ? json?.stop_reason === "max_tokens" : json?.choices?.[0]?.finish_reason === "length";
        answer = { text: extractText(json, anthropic), finished: true, truncated, usage: takeUsage(json?.usage, anthropic, { input: null, cacheWrite: null, cacheRead: null, output: null }) };
        const used = anthropic ? json?.usage?.output_tokens : json?.usage?.completion_tokens;
        opts.onTokens?.(typeof used === "number" ? used : Math.ceil(answer.text.length / 4), typeof used !== "number");
      }
    }
    // a clean close before the stream said it was done is still an answer cut short
    if (!answer.finished) return { ok: false, error: `the connection to ${base} closed before the answer finished` };
    const usage = answer.usage ?? { input: null, cacheWrite: null, cacheRead: null, output: null };
    return answer.truncated ? { ok: true, text: answer.text, truncated: true, usage } : { ok: true, text: answer.text, usage };
  } catch (e) {
    if (timeout.aborted) return { ok: false, error: `timed out after ${seconds(opts.timeoutMs)} s`, timedOut: true };
    if (opts.signal?.aborted) return { ok: false, error: "aborted" };
    if (e instanceof StreamError) {
      const shown = hide(e.data);
      return { ok: false, error: `the endpoint sent an error: ${hide(e.message)}`, stderr: shown };
    }
    if (answered) return { ok: false, error: `the connection to ${base} closed before the answer finished` };
    return { ok: false, error: hide(`no answer from ${base} (${noAnswer(e)})`) };
  }
}

export class EndpointAgent implements Agent {
  name = "endpoint";
  readonly countsTokens = true as const;
  readonly label: string;
  constructor(private rc: EndpointConfig) {
    this.label = rc.model;
  }

  async run(task: AgentTask): Promise<AgentResult> {
    const start = Date.now();
    // what the calls so far used: once an answer has come back it was paid for, whatever happens to it next
    let spent: Partial<AgentResult> = {};
    const fail = (error: string, extra: Partial<AgentResult> = {}): AgentResult => ({
      ok: false, exitCode: null, timedOut: false, stdout: "", stderr: "", durationMs: Date.now() - start, error, ...spent, ...extra,
    });
    const { rc } = this;
    const edit = task.mode === "edit";
    if (edit && !task.allowedPaths?.length) return fail("no allowed paths for edit");

    let key = "";
    if (rc.api_key_env) {
      key = process.env[rc.api_key_env] ?? "";
      if (!key) return fail(`environment variable ${rc.api_key_env} is not set`, { setup: true });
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
    // a retry's tokens add to the first answer's, so the step's count only grows
    let before = 0;
    let last = 0;
    const onTokens = task.onTokens ? (n: number, approx: boolean) => task.onTokens!(before + (last = n), approx) : undefined;
    const tokenOpt = onTokens ? { onTokens } : {};
    const sent = await chat(rc, key, task.model ?? rc.model, task.systemText, prompt, { timeoutMs: task.timeoutMs, signal: task.signal, ...tokenOpt });
    if (!sent.ok) return fail(sent.error, { ...(sent.stderr ? { stderr: sent.stderr } : {}), ...(sent.timedOut ? { timedOut: true } : {}), ...(sent.limit ? { limit: sent.limit } : {}) });
    const text = sent.text;
    const model = task.model ?? rc.model;
    let usage = sent.usage;
    spent = { ...(usage ? { usage } : {}), model };
    // half a file block would be written as the whole file; a read-only step keeps what it got
    if (edit && sent.truncated) return fail("the model stopped at its output limit before finishing", { stdout: text });

    const done = (r: Partial<AgentResult>): AgentResult => ({
      ok: true, exitCode: null, timedOut: false, stdout: text, stderr: "", durationMs: Date.now() - start, ...spent, ...r,
    });
    if (!edit) {
      if (!text.trim()) return fail("empty reply from endpoint", { stdout: text });
      if (task.outputFile) {
        await mkdir(dirname(task.outputFile), { recursive: true });
        await writeFile(task.outputFile, text);
      }
      return done({});
    }
    const members = task.members;
    // in a workspace run, a block for a path in no member is refused in the helper's words, before any other check
    const first = members ? (path: string) => (splitMemberPath(members, path) ? undefined : NOT_A_MEMBER) : undefined;
    const apply = async (answer: string) => {
      const blocks = parseBlocks(answer);
      return { blocks, ...(await applyBlocks(task.cwd, blocks, allowed, refuse, first ? { first } : {})) };
    };
    // every block passed and a write still failed (disk full, permissions): a local problem the model can't fix, so
    // the step fails at once and the model is told nothing
    const writeFailed = (a: { written: string[]; failed: Rejected[] }, stdout: string) =>
      fail(
        `${a.written.length ? `writing the files failed partway; ${a.written.join(", ")} replaced, the rest left as they were` : "writing the files failed, so nothing was written"}:\n${a.failed.map(rejectedLine).join("\n")}`,
        { stdout },
      );
    let applied = await apply(text);
    let log = text;
    if (applied.failed.length) return writeFailed(applied, log);
    if (applied.rejected.length || !applied.blocks.length) {
      // one more try, with exactly what failed, in the time the role has left; applied the same way, all or nothing
      const note = applied.blocks.length ? retryNote(applied.blocks, applied.rejected) : TOOL_CALL.test(text) ? TOOL_CALL_NOTE : NO_BLOCKS_NOTE;
      const left = task.timeoutMs - (Date.now() - start);
      before += last;
      last = 0;
      const again = left > 0
        ? await chat(rc, key, task.model ?? rc.model, task.systemText, prompt + note, { timeoutMs: left, signal: task.signal, ...tokenOpt })
        : ({ ok: false, error: "", timedOut: true } as const);
      log = `${text}\n\n## retry\n${note}\n## second answer\n\n${again.ok ? again.text : ""}`;
      if (again.ok) {
        usage = addUsage(usage, again.usage);
        spent = { ...(usage ? { usage } : {}), model };
      }
      if (!again.ok) {
        if (again.timedOut) return fail(`timed out after ${seconds(task.timeoutMs)} s`, { stdout: log, timedOut: true });
        return fail(again.error, { stdout: log, ...(again.stderr ? { stderr: again.stderr } : {}), ...(again.limit ? { limit: again.limit } : {}) });
      }
      if (again.truncated) return fail("the model stopped at its output limit before finishing", { stdout: log });
      const firstTry = applied;
      applied = await apply(again.text);
      if (applied.failed.length) return writeFailed(applied, log);
      if (!applied.blocks.length && !firstTry.blocks.length) return fail("no FILE or EDIT blocks in the reply", { stdout: log, unusable: true });
      // a second answer with no blocks leaves the first answer's reasons as the ones to fix
      const reasons = applied.rejected.length ? applied.rejected.map(rejectedLine) : applied.blocks.length ? [] : [...firstTry.rejected.map(rejectedLine), "- the second answer had no FILE or EDIT blocks"];
      if (reasons.length) return fail(`the edits could not be applied after one retry, so nothing was written:\n${reasons.join("\n")}`, { stdout: log, unusable: true });
    }
    if (!applied.written.length) return fail("no FILE or EDIT blocks in the reply", { stdout: log, unusable: true });
    return done({ stdout: log });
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
