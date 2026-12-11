import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { OLD_MEMBER_LINE, refuseOldDir, UserError } from "../commands/common.js";
import { DIR, NAME } from "../constants.js";
import { repoTopLevel } from "../git/git.js";

export type Member = { name: string; repo: string };
export type Workspace = { file: string; folder: string; stem: string; stateDir: string; members: Member[]; notes: string[] };

export const WORKSPACE_EXT = ".code-workspace";

/** JSON as editors write it: `//` and block comments outside strings, trailing commas. */
export function parseJsonc(text: string): unknown {
  const src = text.replace(/^﻿/, "");
  const out: string[] = [];
  let lastSig = -1; // index in out of the last character that isn't whitespace
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < src.length && src[j] !== '"') j += src[j] === "\\" ? 2 : 1;
      out.push(src.slice(i, j + 1));
      lastSig = out.length - 1;
      i = j;
    } else if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      i--;
    } else if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end === -1 ? src.length : end + 1;
    } else {
      if ((c === "}" || c === "]") && lastSig >= 0 && out[lastSig] === ",") out[lastSig] = "";
      out.push(c);
      if (!/\s/.test(c)) lastSig = out.length - 1;
    }
  }
  return JSON.parse(out.join(""));
}

/**
 * A name pairloop can use for a member: a folder name in the working folder and the start of every path in a plan or
 * finding, so plain characters only. Not `.` or `..`, and not `.pairloop` (the working folder's own files) or `.git`,
 * in any case.
 */
function safeName(name: string): boolean {
  return /^[A-Za-z0-9._-]+$/.test(name) && name !== "." && name !== ".." && ![DIR, ".git"].includes(name.toLowerCase());
}

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);

function expand(folder: string, p: string): string {
  if (p === "~") return homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return join(homedir(), p.slice(2));
  return isAbsolute(p) ? p : resolve(folder, p);
}

/** Reads a `.code-workspace` file: its folders that are the top of a git repo become members, the rest are skipped with a note. */
export async function readWorkspace(fileArg: string): Promise<Workspace> {
  const abs = resolve(fileArg);
  // refused before it is opened: the state folder and the worktree guard both go by the name's stem
  if (!basename(abs).endsWith(WORKSPACE_EXT)) throw new UserError(`${abs}: a workspace file ends in ${WORKSPACE_EXT}`);
  const text = await readFile(abs, "utf8").catch(() => {
    throw new UserError(`can't read the workspace file ${abs}`);
  });
  return workspaceFromText(abs, text);
}

/** The same as readWorkspace for text that is not on disk yet (its folder must exist); nothing is written. */
export async function workspaceFromText(abs: string, text: string): Promise<Workspace> {
  let json: unknown;
  try {
    json = parseJsonc(text);
  } catch (e) {
    throw new UserError(`can't read ${abs} as JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
  const folderReal = await realpath(dirname(abs));
  const file = join(folderReal, basename(abs));
  if (!basename(abs).endsWith(WORKSPACE_EXT)) throw new UserError(`${file}: a workspace file ends in ${WORKSPACE_EXT}`);
  const stem = basename(abs).slice(0, -WORKSPACE_EXT.length);
  if (stem === "") throw new UserError(`${file}: the file needs a name before ${WORKSPACE_EXT}`);
  const entries = typeof json === "object" && json !== null ? (json as { folders?: unknown }).folders : undefined;
  if (!Array.isArray(entries)) throw new UserError(`${file} has no folders list`);
  const members: Member[] = [];
  const shownBy = new Map<string, string>();
  const notes: string[] = [];
  for (const entry of entries) {
    const e = (entry ?? {}) as { path?: unknown; uri?: unknown; name?: unknown };
    if (e.uri !== undefined) throw new UserError(`${file}: a folder with a uri (${String(e.uri)}) is a remote folder; pairloop only works with folders on this machine`);
    if (typeof e.path !== "string" || e.path === "") throw new UserError(`${file}: a folder entry has no path`);
    const dir = expand(folderReal, e.path);
    const shown = e.path;
    if (!(await isDir(dir))) {
      notes.push(`skipped ${shown}: no such folder`);
      continue;
    }
    const real = await realpath(dir);
    const top = await repoTopLevel(real);
    if (top === null) {
      notes.push(`skipped ${shown}: not a git repository`);
      continue;
    }
    if (top !== real) {
      notes.push(`skipped ${shown}: inside the git repository at ${top}, not its top level`);
      continue;
    }
    const twin = shownBy.get(real);
    if (twin !== undefined) throw new UserError(`${file}: ${real} is listed twice: ${twin} and ${shown}`);
    shownBy.set(real, shown);
    // VS Code's `name` is a display label ("Website (Next.js)"); pairloop's name is a folder name and a path prefix
    const label = typeof e.name === "string" && e.name !== "" ? e.name : undefined;
    let name = label ?? basename(real);
    if (!safeName(name)) {
      if (label === undefined || !safeName(basename(real))) {
        throw new UserError(`${file}: "${name}" can't be a member name (${NAME} uses it as a folder name); give the entry a simple "name" made of letters, digits, ".", "_" and "-"`);
      }
      name = basename(real);
      notes.push(`${label} is shown as ${name}`);
    }
    const same = members.find((m) => m.name.toLowerCase() === name.toLowerCase());
    if (same?.name === name) throw new UserError(`${file}: two folders are both called "${name}": ${same.repo} and ${real}; give one a "name"`);
    // on a disk that ignores case the two would be one folder in the working folder
    if (same) throw new UserError(`${file}: "${same.name}" (${same.repo}) and "${name}" (${real}) are the same name ignoring case; give one a different "name"`);
    members.push({ name, repo: real });
  }
  if (members.length === 0) {
    throw new UserError(`${file} has no git repository to work in${notes.length ? ` (${notes.join("; ")})` : ""}`);
  }
  await refuseOldDir(folderReal, `ws-${stem}`);
  // a member's rules and tests.command live in its own folder; one left under the old name would be silently skipped
  for (const m of members) await refuseOldDir(m.repo, "", `${m.name}: ${OLD_MEMBER_LINE}`);
  return { file, folder: folderReal, stem, stateDir: join(folderReal, DIR, `ws-${stem}`), members, notes };
}

/** The one `.code-workspace` file in `cwd`, when cwd is not inside a git repo; otherwise null. */
export async function findWorkspace(cwd: string): Promise<string | null> {
  if ((await repoTopLevel(cwd)) !== null) return null;
  const all = (await readdir(cwd).catch(() => [] as string[])).filter((n) => n.endsWith(WORKSPACE_EXT) && n.length > WORKSPACE_EXT.length);
  const names: string[] = [];
  for (const n of all) if (await stat(join(cwd, n)).then((x) => x.isFile(), () => false)) names.push(n);
  return names.length === 1 ? join(cwd, names[0]!) : null;
}
