import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import { configSchema } from "./schema.js";

const TIMEOUT_MS = 10_000;
const MAX_BYTES = 64 * 1024;

/** The folder of shipped profiles: two levels up from here, in src/ and in dist/ alike. */
export const PROFILES_DIR = fileURLToPath(new URL("../../profiles/", import.meta.url));

export type Profile = { source: string; text: string; config: unknown };

async function readUrl(url: string, doFetch: typeof fetch): Promise<string> {
  const tooBig = () => new Error(`profile at ${url} is larger than 64 KB`);
  let res: Response;
  try {
    res = await doFetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "follow" });
  } catch (e) {
    throw new Error(`couldn't fetch profile at ${url}: ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(`couldn't fetch profile at ${url}: ${res.status} ${res.statusText}`.trim());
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
      throw new Error(`couldn't read profile at ${url}: ${(e as Error).message}`);
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * A team setup: a config with the roles and settings a team shares. `spec` is a shipped profile's name (a file in
 * `profiles/` without `.yaml`), a file path, or an https URL. The text must be YAML that passes the config schema.
 */
export async function loadProfile(spec: string, opts: { fetch?: typeof fetch } = {}): Promise<Profile> {
  let source = spec;
  let text: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(spec)) {
    if (!/^https:\/\//i.test(spec)) throw new Error("profile URLs must use https");
    text = await readUrl(spec, opts.fetch ?? fetch);
  } else {
    const shipped = /^[A-Za-z0-9_-]+$/.test(spec) ? await readFile(resolve(PROFILES_DIR, `${spec}.yaml`), "utf8").catch(() => null) : null;
    if (shipped !== null) {
      text = shipped;
    } else {
      source = resolve(spec);
      try {
        text = await readFile(source, "utf8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`no profile named or at ${spec}`);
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
    const issues = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`profile ${source} isn't a valid config: ${issues}`);
  }
  return { source, text, config: raw };
}
