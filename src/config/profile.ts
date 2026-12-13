import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import type { z } from "zod";
import { configIssues, configSchema } from "./schema.js";

/** One fetch of a profile, redirects and body included, must finish in this time and size. */
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;
/** Redirects followed at most; every hop must be https. */
const MAX_REDIRECTS = 3;

/** The folder of shipped profiles: two levels up from here, in src/ and in dist/ alike. */
export const PROFILES_DIR = fileURLToPath(new URL("../../profiles/", import.meta.url));

/**
 * `source` names the profile for people, in messages and in the header of the config init writes: a shipped
 * profile's name, a file path as given (the home folder as `~`), or a URL's origin and path only, so a token in its
 * query, a user name and password, or a fragment never reach a committed file or a log. `config` is the profile as
 * written, with only the keys the config schema knows (see onlyKnown).
 */
export type Profile = { source: string; text: string; config: unknown };

/** A URL as `origin + path`, with any user name, password, query and fragment left out. */
export function shownUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return "(an address that can't be read)";
  }
}

/** A file path as the user gave it, with the home folder written as `~`. */
function shownFile(path: string): string {
  const home = homedir();
  if (home && isAbsolute(path) && (path === home || path.startsWith(home + sep))) return `~${path.slice(home.length)}`;
  return path;
}

async function readUrl(url: string, shown: string, doFetch: typeof fetch): Promise<string> {
  const tooBig = () => new Error(`profile at ${shown} is larger than 64 KB`);
  // one deadline for every hop and the body: a slow chain of redirects can't stretch it
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let at = url;
  let res: Response;
  for (let hop = 0; ; hop++) {
    try {
      // redirects are followed here, not by fetch, which would follow one from https to plain http
      res = await doFetch(at, { signal, redirect: "manual" });
    } catch (e) {
      // an error that quotes the address it tried gets the shown form, never the query or the credentials
      throw new Error(`couldn't fetch profile at ${shown}: ${(e as Error).message.replaceAll(at, shownUrl(at)).replaceAll(url, shown)}`);
    }
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (location === null) break;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECTS) throw new Error(`profile at ${shown} redirected more than ${MAX_REDIRECTS} times`);
    let next: URL;
    try {
      next = new URL(location, at);
    } catch {
      throw new Error(`profile at ${shown} redirected to an address that can't be read`);
    }
    if (next.protocol !== "https:") throw new Error(`profile at ${shown} redirected to a non-https address`);
    at = next.href;
  }
  if (!res.ok) throw new Error(`couldn't fetch profile at ${shown}: ${res.status} ${res.statusText}`.trim());
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_BYTES) throw tooBig();
  const chunks: Uint8Array[] = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw tooBig();
        }
        chunks.push(value);
      }
    } catch (e) {
      if (e instanceof Error && e.message === tooBig().message) throw e;
      throw new Error(`couldn't read profile at ${shown}: ${(e as Error).message}`);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

type SchemaDef = {
  type: string;
  innerType?: z.ZodType;
  in?: z.ZodType;
  shape?: Record<string, z.ZodType>;
  valueType?: z.ZodType;
  options?: z.ZodType[];
  element?: z.ZodType;
};
const defOf = (schema: z.ZodType): SchemaDef => (schema as unknown as { _zod: { def: SchemaDef } })._zod.def;
const isMapping = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * `raw` with only the keys `schema` knows, at every level, and its values as written: nothing the schema would add
 * as a default is filled in. A stray key in a team's profile (say `api_key: sk-…` under a role) is dropped here
 * rather than written into every repo's committed config.
 */
export function onlyKnown(raw: unknown, schema: z.ZodType): unknown {
  const def = defOf(schema);
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
    case "prefault":
    case "readonly":
    case "catch":
      return onlyKnown(raw, def.innerType!);
    case "pipe":
      return onlyKnown(raw, def.in!);
    case "object": {
      if (!isMapping(raw)) return raw;
      const shape = def.shape!;
      return Object.fromEntries(Object.entries(raw).filter(([k]) => Object.hasOwn(shape, k)).map(([k, v]) => [k, onlyKnown(v, shape[k]!)]));
    }
    case "record":
      return isMapping(raw) ? Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, onlyKnown(v, def.valueType!)])) : raw;
    case "array":
      return Array.isArray(raw) ? raw.map((v) => onlyKnown(v, def.element!)) : raw;
    case "union": {
      const fits = def.options!.find((o) => o.safeParse(raw).success);
      return fits ? onlyKnown(raw, fits) : raw;
    }
    default:
      return raw;
  }
}

/**
 * A team setup: a config with the roles and settings a team shares. `spec` is a shipped profile's name (a file in
 * `profiles/` without `.yaml`), a file path, or an https URL. The text must be YAML that passes the config schema.
 */
export async function loadProfile(spec: string, opts: { fetch?: typeof fetch } = {}): Promise<Profile> {
  let source = spec;
  let text: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) {
    source = shownUrl(spec);
    if (!/^https:\/\//i.test(spec)) throw new Error("profile URLs must use https");
    text = await readUrl(spec, source, opts.fetch ?? fetch);
  } else {
    const shipped = /^[A-Za-z0-9_-]+$/.test(spec) ? await readFile(resolve(PROFILES_DIR, `${spec}.yaml`), "utf8").catch(() => null) : null;
    if (shipped !== null) {
      text = shipped;
    } else {
      source = shownFile(spec);
      try {
        text = await readFile(resolve(spec), "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no profile named or at ${source}`);
        throw e;
      }
    }
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new Error(`profile ${source} isn't a valid config: not valid YAML: ${(e as Error).message}`);
  }
  const result = configSchema.safeParse(raw ?? {});
  if (!result.success) {
    const issues = configIssues(result.error).map((i) => `${i.path || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`profile ${source} isn't a valid config: ${issues}`);
  }
  return { source, text, config: onlyKnown(raw ?? {}, configSchema) };
}
