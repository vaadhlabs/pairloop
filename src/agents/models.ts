import { mkdir } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { RoleConfig } from "../config/schema.js";
import { findOnPath, hideUserinfo, splitUserinfo } from "../detect/detect.js";
import { readOptional, writeAtomic } from "../util/fs.js";
import { seconds } from "../util/time.js";
import { authHeaders, noAnswer, scrub } from "./endpoint.js";
import { PRESETS, type ModelEntry } from "./presets.js";
import { runProcess } from "./process.js";

export type { ModelEntry };

/**
 * The models a role can pick from. `source` says where the list came from: the tool's own list command, the
 * endpoint's /models, a list built in here, or nowhere (`none`). `note` says in plain words why a list is missing.
 */
export type ModelList = { models: ModelEntry[]; source: "tool" | "endpoint" | "builtin" | "none"; note?: string };

/** The parts of a role that decide its models. */
export type ModelRole = Pick<RoleConfig, "agent" | "endpoint" | "api" | "api_key_env">;

export type ListOptions = {
  /** Skip the cache and ask again. */
  refresh?: boolean;
  /** The config's own agents (`agents:`): a name there is a custom command, which has no list. */
  custom?: readonly string[];
  /** Where the cache lives; the user cache folder when left out. */
  cacheFile?: string;
};

const TOOL_TIMEOUT_MS = 20_000;
const ENDPOINT_TIMEOUT_MS = 10_000;
const TTL_MS = 24 * 60 * 60 * 1000;

/** `$XDG_CACHE_HOME/pairloop/models.json`, or `~/.cache/pairloop/models.json`. */
export function modelCacheFile(): string {
  const base = process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "pairloop", "models.json");
}

type Cache = Record<string, { at: number; source: "tool" | "endpoint"; models: ModelEntry[] }>;

async function readCache(file: string): Promise<Cache> {
  try {
    const v = JSON.parse((await readOptional(file)) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Cache) : {};
  } catch {
    return {};
  }
}

/** The writes to each cache file, one after another, so two listings finishing together both land. */
const writing = new Map<string, Promise<void>>();

/**
 * Adds one entry: under this process's lock for the file, the cache is read again, expired entries go, the entry
 * goes in, and the whole is written to a temp file and renamed into place.
 */
async function writeCache(file: string, key: string, entry: Cache[string]): Promise<void> {
  const write = async () => {
    try {
      const cache = await readCache(file);
      for (const [k, v] of Object.entries(cache)) if (!v || Date.now() - v.at > TTL_MS) delete cache[k];
      cache[key] = entry;
      await mkdir(dirname(file), { recursive: true });
      await writeAtomic(file, JSON.stringify(cache, null, 2) + "\n");
    } catch {
      // a cache that can't be written only means asking again next time
    }
  };
  const done = (writing.get(file) ?? Promise.resolve()).then(write);
  writing.set(file, done);
  await done;
  if (writing.get(file) === done) writing.delete(file);
}

/** Listings under way, by cache file and key: four roles on one tool start one `cursor-agent --list-models`. */
const asking = new Map<string, Promise<ModelEntry[]>>();

/** What a role's model list is named by in notes and in doctor: the tool, or the endpoint's address without its password. */
export function modelSourceName(rc: ModelRole): string {
  if (rc.agent) return rc.agent;
  return rc.endpoint ? hideUserinfo(rc.endpoint) : "the endpoint";
}

/**
 * The models a role can pick from. A command agent's come from its preset: a fixed list (claude-code) or its own
 * list command (cursor-agent, 20 s cap). An endpoint called directly is asked `GET <endpoint>/models` with the role's
 * key (10 s cap). Both are cached for 24 h per tool or endpoint; `refresh` asks again. Never throws: a list that
 * can't be had comes back empty with a note, and an error never carries the key or the address's password.
 */
export async function listModels(rc: ModelRole, opts: ListOptions = {}): Promise<ModelList> {
  if (rc.agent) {
    if (opts.custom?.includes(rc.agent)) return { models: [], source: "none", note: `${rc.agent} is your own command, so its models can't be listed` };
    const preset = PRESETS[rc.agent];
    const how = preset?.models;
    if (!preset || !how) return { models: [], source: "none", note: `there is no known way to list ${rc.agent}'s models` };
    if ("builtin" in how) return { models: [...how.builtin], source: "builtin" };
    const key = `tool:${rc.agent}`;
    return cached(key, "tool", opts, async () => {
      const bin = await findOnPath(preset.bin);
      if (!bin) throw new Error(`${preset.bin} isn't on PATH`);
      const raw = await runProcess([bin, ...how.argv], { cwd: process.cwd(), timeoutMs: TOOL_TIMEOUT_MS });
      if (raw.timedOut) throw new Error(`it didn't answer within ${seconds(TOOL_TIMEOUT_MS)} s`);
      if (raw.exitCode !== 0) {
        const line = (raw.stderr || raw.stdout).split(/\r?\n/).find((l) => l.trim())?.trim();
        throw new Error(`\`${preset.bin} ${how.argv.join(" ")}\` exited with code ${raw.exitCode ?? "none"}${line ? `: ${line.slice(0, 200)}` : ""}`);
      }
      const models = how.parse(raw.stdout);
      if (!models.length) throw new Error(`\`${preset.bin} ${how.argv.join(" ")}\` listed no models`);
      return models;
    }, rc);
  }
  if (!rc.endpoint) return { models: [], source: "none", note: "the role has no tool or endpoint yet" };
  const endpoint = rc.endpoint;
  const { clean } = splitUserinfo(endpoint);
  const key = `endpoint:${rc.api ?? "openai"}:${clean.replace(/\/+$/, "")}:${rc.api_key_env ?? ""}`;
  return cached(key, "endpoint", opts, () => endpointModels({ ...rc, endpoint }), rc);
}

async function cached(key: string, source: "tool" | "endpoint", opts: ListOptions, fetch: () => Promise<ModelEntry[]>, rc: ModelRole): Promise<ModelList> {
  const file = opts.cacheFile ?? modelCacheFile();
  if (!opts.refresh) {
    const hit = (await readCache(file))[key];
    if (hit && Array.isArray(hit.models) && Date.now() - hit.at <= TTL_MS) return { models: hit.models, source: hit.source };
  }
  const flight = `${file}\0${key}`;
  let ask = asking.get(flight);
  if (!ask) {
    ask = (async () => {
      const models = await fetch();
      await writeCache(file, key, { at: Date.now(), source, models });
      return models;
    })().finally(() => asking.delete(flight));
    asking.set(flight, ask);
  }
  try {
    return { models: await ask, source };
  } catch (e) {
    const cause = e instanceof Error ? e.message : String(e);
    const what = rc.agent ? `${rc.agent}'s models` : `the models at ${modelSourceName(rc)}`;
    return { models: [], source: "none", note: `couldn't list ${what}: ${cause}` };
  }
}

/**
 * `GET <endpoint>/models` with the key sent the way a run sends it (Bearer for openai, x-api-key and
 * anthropic-version for anthropic) and `user:pass@` as Basic auth. Reads `data[].id`, and Anthropic's
 * `display_name` as the label. Listing models costs nothing. Errors are scrubbed of the key and the password.
 */
async function endpointModels(rc: ModelRole & { endpoint: string }): Promise<ModelEntry[]> {
  const key = rc.api_key_env ? (process.env[rc.api_key_env] ?? "") : "";
  const { clean, basic, secrets, fragments, names } = splitUserinfo(rc.endpoint);
  const hide = (text: string) => scrub(text, [key, ...secrets], [...fragments, ...names]);
  const base = clean.replace(/\/+$/, "");
  // Anthropic's list comes in pages of 20 unless asked for more; 1000 is its largest page
  const url = rc.api === "anthropic" ? `${base}/models?limit=1000` : `${base}/models`;
  let res: { status: number; body: string };
  try {
    res = await get(url, authHeaders(rc.api, key, basic), ENDPOINT_TIMEOUT_MS);
  } catch (e) {
    if ((e as Error).name === "TimeoutError" || (e as Error).name === "AbortError") throw new Error(`no answer within ${seconds(ENDPOINT_TIMEOUT_MS)} s`);
    if (/^the answer is over /.test((e as Error).message)) throw e;
    throw new Error(`no answer (${noAnswer(e)})`);
  }
  if (res.status < 200 || res.status >= 300) {
    const line = (hide(res.body).split(/\r?\n/).find((l) => l.trim()) ?? "").trim().slice(0, 200);
    throw new Error(`HTTP ${res.status}${line ? `: ${line}` : ""}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(res.body);
  } catch {
    throw new Error("the answer isn't JSON");
  }
  const data = (json as { data?: unknown })?.data;
  if (!Array.isArray(data)) throw new Error("the answer has no data list");
  const out: ModelEntry[] = [];
  for (const m of data) {
    const id = (m as { id?: unknown })?.id;
    if (typeof id !== "string" || !id || out.some((x) => x.id === id)) continue;
    const name = (m as { display_name?: unknown }).display_name;
    out.push({ id, label: typeof name === "string" && name.trim() ? name.trim() : id });
  }
  return out;
}

/** The most of a /models answer that is read; a list of every model an endpoint serves is far smaller. */
export const MODELS_BODY_MAX = 2 * 1024 * 1024;

/** A GET with node:http(s), off the shared keep-alive agent, read whole up to MODELS_BODY_MAX. */
function get(address: string, headers: Record<string, string>, timeoutMs: number): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const url = new URL(address);
    const send = url.protocol === "https:" ? httpsRequest : httpRequest;
    const req = send(url, { method: "GET", headers, signal: AbortSignal.timeout(timeoutMs), agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MODELS_BODY_MAX) {
          req.destroy(new Error(`the answer is over ${MODELS_BODY_MAX / 1024 / 1024} MB`));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end();
  });
}

/**
 * doctor's line when a role's model isn't in a list it could get: `roles.<role>.model "<id>" isn't one of <agent>'s
 * models; see pairloop models <role>`. Null when the model is in the list, or there is no model, no list, or only a
 * built-in one.
 */
export function modelMismatch(role: string, rc: ModelRole & { model?: string | undefined }, list: ModelList, name = "pairloop"): string | null {
  // a built-in list is a few aliases; the tool takes full model ids too, so one outside it isn't wrong
  if (list.source === "builtin") return null;
  if (!rc.model || !list.models.length || list.models.some((m) => m.id === rc.model)) return null;
  const whose = rc.agent ? `${rc.agent}'s models` : `the models at ${modelSourceName(rc)}`;
  return `roles.${role}.model "${rc.model}" isn't one of ${whose}; see ${name} models ${role}`;
}
