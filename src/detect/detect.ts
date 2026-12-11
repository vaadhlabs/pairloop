import { access, stat, constants } from "node:fs/promises";
import { execa } from "execa";
import { NAME } from "../constants.js";
import { delimiter, join } from "node:path";
import { PRESETS, PRESET_NAMES } from "../agents/presets.js";
import { configSchema, type Config, type RoleConfig } from "../config/schema.js";

export type Endpoint = { url: string; models: string[] };

async function isExecutable(file: string): Promise<boolean> {
  try {
    if (!(await stat(file)).isFile()) return false;
    if (process.platform !== "win32") await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Where `bin` lives: the file itself when it names a path, else the first match on PATH. */
export async function findOnPath(bin: string, pathEnv: string | undefined = process.env.PATH ?? process.env.Path): Promise<string | null> {
  const exts = process.platform === "win32"
    ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean)]
    : [""];
  const dirs = /[\\/]/.test(bin) ? [""] : (pathEnv ?? "").split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = dir ? join(dir, bin + ext) : bin + ext;
      if (await isExecutable(file)) return file;
    }
  }
  return null;
}

export { hideUserinfo, splitUserinfo } from "../util/userinfo.js";

/** Preset names whose executable is on PATH. */
export async function detectAgents(pathEnv: string | undefined = process.env.PATH ?? process.env.Path): Promise<string[]> {
  const found: string[] = [];
  for (const name of PRESET_NAMES) {
    if (await findOnPath(PRESETS[name]!.bin, pathEnv)) found.push(name);
  }
  return found;
}

/** Ports local model servers use out of the box: Ollama, LM Studio, llama.cpp, vLLM. */
export const DEFAULT_PORTS: readonly number[] = Object.freeze([11434, 1234, 8080, 8000]);

export type Listener = { host: string; port: number };

/** Hosts a socket can be reached on from this machine, mapped to the address to ask. */
function localHost(raw: string): string | null {
  const h = raw.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "::1") return "[::1]";
  if (h === "*" || h === "0.0.0.0" || h === "::" || h === "localhost" || h.startsWith("127.")) return "127.0.0.1";
  return null;
}

/** The listening TCP sockets in lsof -F, ss -Hltn or netstat -ano output that this machine can reach. */
export function parseListeners(text: string, kind: "lsof" | "ss" | "netstat"): Listener[] {
  const addrs: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (kind === "lsof") {
      if (line.startsWith("n")) addrs.push(line.slice(1));
    } else if (kind === "ss") {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === "LISTEN" && cols[3]) addrs.push(cols[3]);
    } else {
      const cols = line.trim().split(/\s+/);
      if (cols[0] === "TCP" && cols[3] === "LISTENING" && cols[1]) addrs.push(cols[1]);
    }
  }
  const seen = new Set<string>();
  const out: Listener[] = [];
  for (const addr of addrs) {
    const m = /^(.*):(\d+)$/.exec(addr);
    if (!m) continue;
    const host = localHost(m[1] as string);
    const port = Number(m[2]);
    if (!host || !(port > 0 && port < 65536) || seen.has(`${host}:${port}`)) continue;
    seen.add(`${host}:${port}`);
    out.push({ host, port });
  }
  return out;
}

/** What listens on this machine, from the platform's own tool. An empty list when the tool is missing or fails. */
export async function listeningSockets(): Promise<Listener[]> {
  const tries: Array<[string, string[], "lsof" | "ss" | "netstat"]> =
    process.platform === "win32"
      ? [["netstat", ["-ano", "-p", "TCP"], "netstat"]]
      : [["lsof", ["-nP", "-iTCP", "-sTCP:LISTEN", "-Fn"], "lsof"], ["ss", ["-Hltn"], "ss"]];
  for (const [bin, args, kind] of tries) {
    const r = await execa(bin, args, { reject: false, timeout: 3000 }).catch(() => null);
    if (r && r.exitCode === 0 && r.stdout) return parseListeners(r.stdout, kind);
  }
  return [];
}

/** Base URLs named by OPENAI_BASE_URL / OPENAI_API_BASE and OLLAMA_HOST, kept only when they point at this machine. */
export function envEndpoints(env: Record<string, string | undefined> = process.env): string[] {
  const out: string[] = [];
  for (const raw of [env.OPENAI_BASE_URL, env.OPENAI_API_BASE]) {
    if (!raw) continue;
    try {
      if (localHost(new URL(raw).hostname)) out.push(raw.replace(/\/+$/, ""));
    } catch {
      // not a URL
    }
  }
  if (env.OLLAMA_HOST !== undefined) {
    // Ollama accepts host, host:port or a URL; a bind address like 0.0.0.0 means "ask locally"
    const text = env.OLLAMA_HOST.includes("://") ? env.OLLAMA_HOST : `http://${env.OLLAMA_HOST || "127.0.0.1"}`;
    try {
      const u = new URL(text);
      const host = localHost(u.hostname);
      if (host) out.push(`${u.protocol}//${host === "[::1]" ? host : u.hostname === "0.0.0.0" ? "127.0.0.1" : u.hostname}:${u.port || "11434"}/v1`);
    } catch {
      // not usable
    }
  }
  return out;
}

/** The base an endpoint agent expects: no trailing slash, ending in /v1. */
export function endpointBase(url: string): string {
  const u = url.replace(/\/+$/, "");
  return /\/v1$/.test(u) ? u : `${u}/v1`;
}

/** An OpenAI-style server at this base (ends in /v1) and the models it lists, or null. Never throws. */
export async function probeEndpoint(url: string, timeoutMs = 500): Promise<Endpoint | null> {
  try {
    const res = await fetch(`${url}/models`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: unknown } | null;
    // an OpenAI-style model list has a data array; any other server on the port is not an endpoint
    if (!Array.isArray(body?.data)) return null;
    const models = body.data.map((m) => (m as { id?: unknown })?.id).filter((id): id is string => typeof id === "string");
    return { url, models };
  } catch {
    return null;
  }
}

export type EndpointSearch = {
  /** Endpoints the user named; asked first and listed first. */
  urls?: string[];
  /** Ports to ask on 127.0.0.1; defaults to DEFAULT_PORTS. */
  ports?: readonly number[];
  /** Where OPENAI_BASE_URL and OLLAMA_HOST are read from; defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** What listens on this machine; defaults to the platform's tool. Every listener is asked for a model list. */
  listeners?: () => Promise<Listener[]>;
  timeoutMs?: number;
};

/** At most this many listening ports are asked, so a busy machine can't make init slow. */
const MAX_PROBES = 256;

/**
 * Local OpenAI-style servers, on any port: the ones the user named, the ones the environment names, the usual
 * ports, then every port something listens on. A bare list of ports asks only those (tests use this). Never throws.
 */
export async function detectEndpoints(search: EndpointSearch | number[] = {}, timeoutMs = 500): Promise<Endpoint[]> {
  const s: EndpointSearch = Array.isArray(search) ? { ports: search, env: {}, listeners: async () => [], timeoutMs } : search;
  const wait = s.timeoutMs ?? timeoutMs;
  const urls = [
    ...(s.urls ?? []).map(endpointBase),
    ...envEndpoints(s.env ?? process.env).map(endpointBase),
    ...(s.ports ?? DEFAULT_PORTS).map((p) => `http://127.0.0.1:${p}/v1`),
  ];
  const listening = await (s.listeners ?? listeningSockets)().catch(() => [] as Listener[]);
  urls.push(...listening.map((l) => `http://${l.host}:${l.port}/v1`));
  const unique = [...new Set(urls)].slice(0, MAX_PROBES);
  return (await Promise.all(unique.map((u) => probeEndpoint(u, wait)))).filter((e): e is Endpoint => e !== null);
}

const READ_ONLY_ORDER = ["claude-code", "codex", "cursor-agent"];
const EDIT_ORDER = ["claude-code", "codex", "cursor-agent", "aider", "opencode", "gemini", "agy", "grok"];

export type Suggestion = {
  config: Config;
  /** One line per role saying what was detected, for the comment next to it. */
  notes: { planner: string; implementer: string; reviewer: string; escalation: string };
  /** Set when the endpoint's model list was empty and "default" stands in. */
  needsModel: boolean;
};

export function suggest(agents: string[], endpoints: Endpoint[]): Suggestion {
  const has = (n: string) => agents.includes(n);
  const ep = endpoints[0];
  const epModel = ep?.models[0] ?? "default";
  const needsModel = !!ep && ep.models.length === 0;
  const epNote = ep ? `local endpoint ${ep.url}, model ${epModel}${needsModel ? " (the server listed no models; set the real name)" : ""}` : "";

  const ro = READ_ONLY_ORDER.find((n) => has(n) && PRESETS[n]?.readOnly);
  let planner: RoleConfig;
  let pNote: string;
  if (ro) {
    planner = { agent: ro, timeout_s: 1800 };
    pNote = `detected ${ro} (${PRESETS[ro]!.bin}) on PATH, which can run read-only`;
  } else if (ep) {
    planner = { endpoint: ep.url, model: epModel, timeout_s: 1800 };
    pNote = `no read-only agent found; using ${epNote}`;
  } else {
    planner = { agent: "claude-code", timeout_s: 1800 };
    pNote = `nothing detected — install an agent CLI or point a role at a model endpoint, then run ${NAME} doctor`;
  }
  const reviewer: RoleConfig = { ...planner };
  const rNote = pNote;

  let implementer: RoleConfig;
  let iNote: string;
  if (ep && has("aider")) {
    implementer = { agent: "aider", endpoint: ep.url, model: `openai/${epModel}`, timeout_s: 1800 };
    iNote = `aider driving ${epNote}`;
  } else if (ep) {
    implementer = { endpoint: ep.url, model: epModel, timeout_s: 1800 };
    iNote = `${epNote}, through the built-in editor`;
  } else {
    const first = EDIT_ORDER.find(has);
    implementer = { agent: first ?? "claude-code", timeout_s: 1800 };
    iNote = first ? `detected ${first} on PATH` : pNote;
  }

  const esc = READ_ONLY_ORDER.find((n) => has(n) && n !== implementer.agent);
  const escalation: Config["roles"]["escalation"] = esc ? { agent: esc, timeout_s: 1800 } : "none";
  const eNote = esc ? `detected ${esc} on PATH, a different tool from the implementer` : "no second agent found; a stuck run stops for you";

  const config = configSchema.parse({ version: 1, roles: { planner, implementer, reviewer, escalation } });
  return { config, notes: { planner: pNote, implementer: iNote, reviewer: rNote, escalation: eNote }, needsModel };
}

export function suggestConfig(agents: string[], endpoints: Endpoint[]): Config {
  return suggest(agents, endpoints).config;
}
