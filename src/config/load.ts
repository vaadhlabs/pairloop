import { mkdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { Document, isMap, isSeq, parse, parseDocument } from "yaml";
import { DIR, NAME } from "../constants.js";
import { MAX_RULE_FILE_BYTES } from "../rules/load.js";
import { writeAtomic } from "../util/fs.js";
import { workspaceArg } from "../util/shell.js";
import type { Workspace } from "../workspace/file.js";
import { configSchema, type Config } from "./schema.js";

export { DEFAULTS } from "./schema.js";
export type { Config, RoleConfig, RoleName } from "./schema.js";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

/** The config, failing on a missing file, bad YAML or a bad value. Unknown keys are ignored; see loadConfigWithWarnings. */
export async function loadConfig(root: string): Promise<Config> {
  return (await loadConfigWithWarnings(root)).config;
}

/** loadConfig, plus one warning per unknown key (a misspelling is ignored, not fatal, so say so). */
export async function loadConfigWithWarnings(root: string): Promise<{ config: Config; warnings: string[] }> {
  const out = await loadConfigFile(join(root, DIR, "config.yaml"), `${NAME} init`, `${DIR}/config.yaml`);
  const { tests, worktree } = out.config;
  if (Object.keys(tests.members).length || Object.keys(worktree.members).length) {
    out.warnings.push(`${DIR}/config.yaml: tests.members and worktree.members only apply to workspace runs and are ignored here`);
  }
  return out;
}

async function loadConfigFile(file: string, initHint: string, label: string): Promise<{ config: Config; warnings: string[] }> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new ConfigError(`no config at ${file}; run \`${initHint}\` to create one`);
    }
    throw e;
  }
  return parseConfigText(file, text, label);
}

function parseConfigText(file: string, text: string, label: string): { config: Config; warnings: string[] } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError(`${file} is not valid YAML: ${(e as Error).message}`);
  }
  const result = configSchema.safeParse(raw ?? {});
  if (!result.success) {
    const lines = result.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`invalid config ${file}:\n${lines.join("\n")}`);
  }
  const warnings = unknownKeys(raw ?? {}, result.data).map((k) => `${label}: unknown key ${k.path} is ignored`);
  return { config: result.data, warnings };
}

/** A workspace's config, from `<stateDir>/config.yaml`. A name under tests.members or worktree.members that isn't a member is refused. */
export async function loadWorkspaceConfig(ws: Workspace): Promise<Config> {
  return (await loadWorkspaceConfigWithWarnings(ws)).config;
}

/** loadWorkspaceConfig, plus one warning per unknown key, like loadConfigWithWarnings. */
export async function loadWorkspaceConfigWithWarnings(ws: Workspace): Promise<{ config: Config; warnings: string[] }> {
  const file = join(ws.stateDir, "config.yaml");
  const { config, warnings } = await loadConfigFile(file, `${NAME} init${workspaceArg(ws.file)}`, `${DIR}/${basename(ws.stateDir)}/config.yaml`);
  const names = new Set(ws.members.map((m) => m.name));
  const lines = (["tests", "worktree"] as const).flatMap((section) =>
    Object.keys(config[section].members)
      .filter((n) => !names.has(n))
      .map((n) => `${section}.members.${n}: not a member of the workspace (members: ${[...names].join(", ")})`),
  );
  if (lines.length) throw new ConfigError(`invalid config ${file}:\n${lines.join("\n")}`);
  return { config, warnings };
}

/** The test command for one member: tests.members[name] if set (null means none), else the member repo's own tests.command. A broken member config is a note, never an error. */
export async function memberTests(ws: Workspace, config: Config, name: string): Promise<{ command: string | null; note?: string }> {
  const set = config.tests.members;
  if (Object.hasOwn(set, name)) return { command: set[name] ?? null };
  const member = ws.members.find((m) => m.name === name);
  if (!member) return { command: null, note: `${name}: not a member of the workspace; no tests` };
  const none = (why: string) => ({ command: null, note: `${name}: ${why}; no tests for it` });
  const rel = `${DIR}/config.yaml`;
  // The file text never goes in the note: it is the member's, and only the kind of failure is ours to say.
  let text: string;
  try {
    const repoReal = await realpath(member.repo);
    const file = await realpath(join(member.repo, DIR, "config.yaml"));
    if (!file.startsWith(repoReal + sep)) return none(`its ${rel} resolves outside the repo and was not read`);
    const st = await stat(file);
    // a fifo or device would block or never end; only a regular file is read
    if (!st.isFile()) return none(`its ${rel} is not a regular file and was not read`);
    const size = st.size;
    if (size > MAX_RULE_FILE_BYTES) return none(`its ${rel} is over ${MAX_RULE_FILE_BYTES / 1024} KB and was not read`);
    text = await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return none(code === "ENOENT" ? `no ${rel}` : `its ${rel} can't be read (${code ?? "error"})`);
  }
  try {
    return { command: parseConfigText(rel, text, rel).config.tests.command };
  } catch (e) {
    if (!(e instanceof ConfigError)) throw e;
    return none(`its ${rel} is invalid`);
  }
}

/** A member's worktree settings: its own link and setup where set, the workspace's values where not. */
export function memberWorktree(config: Config, name: string): Omit<Config["worktree"], "members"> {
  const { members, ...rest } = config.worktree;
  const own = Object.hasOwn(members, name) ? members[name]! : {};
  return { ...rest, link: own.link ?? rest.link, setup: own.setup !== undefined ? own.setup : rest.setup };
}

export type FieldError = { path: string; message: string };

const isPlain = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const at = (v: unknown, path: string[]): unknown => path.reduce<unknown>((o, k) => (isPlain(o) ? o[k] : Array.isArray(o) ? o[Number(k)] : undefined), v);

/**
 * Makes the YAML at `path` equal `value`, touching as little as possible: a value already in the file is
 * left alone when it matches, and one that is not in the file is added only when it differs from `baseline`
 * (what the file means without it, defaults included). Comments on untouched nodes stay.
 */
function merge(doc: Document, path: string[], value: unknown, baseline: unknown): void {
  const node = path.length ? doc.getIn(path, true) : doc.contents;
  if (isPlain(value) && (isMap(node) || node === undefined)) {
    if (isMap(node)) {
      // Only keys the schema knows can be removed; a key someone added by hand is not ours to delete.
      const known = at(baseline, path);
      for (const key of node.items.map((i) => String((i.key as { value?: unknown })?.value ?? i.key))) {
        if (!isPlain(known) || !Object.hasOwn(known, key)) continue;
        if (!Object.hasOwn(value, key) || value[key] === undefined) doc.deleteIn([...path, key]);
      }
    }
    for (const [key, v] of Object.entries(value)) if (v !== undefined) merge(doc, [...path, key], v, baseline);
    return;
  }
  // a list of the same length (an escalation list) is merged entry by entry, so defaults the page filled in stay out
  if (Array.isArray(value) && isSeq(node) && node.items.length === value.length && value.every((v) => isPlain(v))) {
    value.forEach((v, i) => merge(doc, [...path, String(i)], v, baseline));
    return;
  }
  if (node === undefined) {
    if (!same(at(baseline, path), value)) doc.setIn(path, value);
    return;
  }
  const current = (node as { toJS: (d: Document) => unknown }).toJS(doc);
  if (!same(current, value)) doc.setIn(path, value);
}

/** Keys of `input` that the schema dropped from `parsed`: misspellings and made-up names. */
function unknownKeys(input: unknown, parsed: unknown, path: string[] = []): FieldError[] {
  if (Array.isArray(input)) {
    return input.flatMap((v, i) => unknownKeys(v, Array.isArray(parsed) ? parsed[i] : undefined, [...path, String(i)]));
  }
  if (!isPlain(input) || !isPlain(parsed)) return [];
  return Object.entries(input).flatMap(([k, v]) =>
    Object.hasOwn(parsed, k) ? unknownKeys(v, parsed[k], [...path, k]) : [{ path: [...path, k].join("."), message: "unknown key" }],
  );
}

/**
 * Validates `next` against the config schema and writes it to config.yaml, keeping the comments of the file
 * already there and writing only what differs from the defaults or is already in the file. Unknown keys are
 * refused (loadConfig stays lenient). Nothing is written when validation fails.
 */
export async function saveConfig(root: string, next: unknown): Promise<{ ok: true } | { ok: false; errors: FieldError[] }> {
  return saveConfigIn(join(root, DIR), next);
}

/** saveConfig for a workspace: its `<stateDir>/config.yaml`, and a name under tests.members or worktree.members must be a member. */
export async function saveWorkspaceConfig(ws: Workspace, next: unknown): Promise<{ ok: true } | { ok: false; errors: FieldError[] }> {
  const names = ws.members.map((m) => m.name);
  const errors = (["tests", "worktree"] as const).flatMap((section) => {
    const members = at(next, [section, "members"]);
    return isPlain(members)
      ? Object.keys(members)
          .filter((n) => !names.includes(n))
          .map((n) => ({ path: `${section}.members.${n}`, message: `not a member of the workspace (members: ${names.join(", ")})` }))
      : [];
  });
  return errors.length ? { ok: false, errors } : saveConfigIn(ws.stateDir, next);
}

/** Writes `<dir>/config.yaml` the way saveConfig does; `dir` is a project's `.pairloop` or a workspace's state folder. */
async function saveConfigIn(dir: string, next: unknown): Promise<{ ok: true } | { ok: false; errors: FieldError[] }> {
  const file = join(dir, "config.yaml");
  let text = "";
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  const doc = parseDocument(text);
  if (doc.errors.length) return { ok: false, errors: [{ path: "", message: `${file} is not valid YAML: ${doc.errors[0]!.message}` }] };
  if (!isPlain(next)) return { ok: false, errors: [{ path: "", message: "config must be an object" }] };
  // the run's own copy of the escalation list, never a key of the file
  const { escalations: _derived, ...asSent } = next;
  next = asSent;

  const asked = configSchema.safeParse(next);
  const errors: FieldError[] = asked.success ? unknownKeys(next, asked.data) : [];
  if (errors.length) return { ok: false, errors };

  const before = configSchema.safeParse(doc.toJS() ?? {});
  const baseline = before.success ? before.data : undefined;
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as unknown as typeof doc.contents;
  const was = doc.toJS();
  merge(doc, [], next, baseline);
  const result = configSchema.safeParse(doc.toJS());
  if (!result.success) {
    return { ok: false, errors: result.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  }
  if (text !== "" && same(was, doc.toJS())) return { ok: true }; // nothing changed: leave the file byte for byte
  await mkdir(dir, { recursive: true });
  await writeAtomic(file, doc.toString());
  return { ok: true };
}
