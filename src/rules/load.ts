import { realpath, stat, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { DIR } from "../constants.js";
import type { RoleName } from "../config/schema.js";
import { readOptional } from "../util/fs.js";
import { personalRulesDir } from "./personal.js";
import { RULE_NAMES } from "./templates.js";

/**
 * Folders holding `shared.md` and `<role>.md`, one per level. A repo named "" is labelled "Rules for this repo", and
 * only when another level has text too. A repo with `within` (a workspace run's member) is read like the personal
 * level, and only from files that really live inside `within`; one without is read strictly, as a project's own.
 */
export type RuleSources = {
  personal: string;
  workspace?: string;
  /** The workspace's state folder: a workspace rule file, or its folder, that resolves outside it is skipped. */
  workspaceWithin?: string;
  repos: Array<{ name: string; dir: string; within?: string }>;
};

/** The most a personal or workspace rule file may hold; a bigger one is skipped with a warning. */
export const MAX_RULE_FILE_BYTES = 256 * 1024;

/** The sources of a single-repo run: the personal folder and the project's own rules. */
export function singleRepoSources(project: string): RuleSources {
  return { personal: personalRulesDir(), repos: [{ name: "", dir: join(project, DIR, "rules") }] };
}

/**
 * A rule file at the personal, workspace or a member's level. It may be a symlink (dotfile managers link them), but
 * nothing that can't be read as a file of sensible size: that is skipped with a note, never thrown, so a bad folder
 * can't stop a run. With `within` (a member's repo, a workspace's state folder) a file or folder that resolves outside
 * it is skipped too.
 */
export async function readLenient(path: string, notes: string[], within?: string): Promise<string | undefined> {
  try {
    let file = path;
    if (within !== undefined) {
      // a member's or the workspace's rules are their own: a link that leads out is never followed
      file = await realpath(path);
      const top = await realpath(within);
      if (!file.startsWith(top + sep)) {
        notes.push(`skipped ${path}: it resolves outside ${within}`);
        return undefined;
      }
    }
    const st = await stat(file);
    if (!st.isFile()) {
      notes.push(`skipped ${path}: not a file`);
      return undefined;
    }
    if (st.size > MAX_RULE_FILE_BYTES) {
      notes.push(`skipped ${path}: ${Math.ceil(st.size / 1024)} KB is over the ${MAX_RULE_FILE_BYTES / 1024} KB limit for a rule file`);
      return undefined;
    }
    return await readFile(file, "utf8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    notes.push(`skipped ${path}: ${code ?? (e instanceof Error ? e.message : String(e))}`);
    return undefined;
  }
}

/** How a level is read: strictly (a project's own rules), leniently, or leniently and only from inside a repo. */
type ReadMode = { lenient: false } | { lenient: true; within?: string };

async function levelText(dir: string, names: string[], mode: ReadMode, notes: string[]): Promise<string> {
  const parts: Array<string | undefined> = [];
  for (const n of names) {
    const path = join(dir, `${n}.md`);
    parts.push(mode.lenient ? await readLenient(path, notes, mode.within) : await readOptional(path));
  }
  return parts
    .filter((p): p is string => p !== undefined)
    .map((p) => p.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Whether a lenient level (personal, workspace, a workspace member's) has any rule text for any role, and what was
 * skipped. `within` keeps a member's files inside its repo.
 */
export async function inspectLevel(dir: string, within?: string): Promise<{ hasText: boolean; notes: string[] }> {
  const notes: string[] = [];
  let hasText = false;
  for (const n of RULE_NAMES) if ((await levelText(dir, [n], { lenient: true, ...(within !== undefined ? { within } : {}) }, notes)) !== "") hasText = true;
  return { hasText, notes };
}

export type LoadedRules = {
  text: string;
  tokens: number;
  warning?: string;
  /** Files skipped at the personal, workspace or a workspace member's level, one line each. */
  notes: string[];
  /** The personal folder, when it contributed text. */
  personalFrom?: string;
};

export async function loadRules(sources: RuleSources, role: RoleName, maxTokens: number): Promise<LoadedRules> {
  const notes: string[] = [];
  const names = ["shared", role];
  const levels: Array<{ heading: string; text: string }> = [
    { heading: "## Your rules", text: await levelText(sources.personal, names, { lenient: true }, notes) },
  ];
  const personalHasText = levels[0]!.text !== "";
  if (sources.workspace !== undefined) {
    const mode: ReadMode = { lenient: true, ...(sources.workspaceWithin !== undefined ? { within: sources.workspaceWithin } : {}) };
    levels.push({ heading: "## Workspace rules", text: await levelText(sources.workspace, names, mode, notes) });
  }
  for (const r of sources.repos) {
    const mode: ReadMode = r.within !== undefined ? { lenient: true, within: r.within } : { lenient: false };
    levels.push({ heading: r.name === "" ? "" : `## Rules for ${r.name}`, text: await levelText(r.dir, names, mode, notes) });
  }
  const present = levels.filter((l) => l.text !== "");
  const labelled = present.length > 1;
  const text = present.map((l) => (labelled ? `${l.heading || "## Rules for this repo"}\n\n${l.text}` : l.text)).join("\n\n");
  const tokens = Math.ceil(text.length / 4);
  const out: LoadedRules = { text, tokens, notes };
  if (personalHasText) out.personalFrom = sources.personal;
  if (tokens > maxTokens) {
    if (present.length > 1) {
      const largest = present.reduce((a, b) => (b.text.length > a.text.length ? b : a));
      const name = (largest.heading || "## Rules for this repo").replace(/^## /, "");
      out.warning = `rules for ${role} are about ${tokens} tokens, over the ${maxTokens} limit (rules.max_tokens); the largest level is "${name}"`;
    } else {
      out.warning = `shared.md plus ${role}.md is about ${tokens} tokens, over the ${maxTokens} limit (rules.max_tokens)`;
    }
  }
  return out;
}
