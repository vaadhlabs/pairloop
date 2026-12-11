import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { DIR } from "../constants.js";

/** A whole file: required for a new file, allowed for a rewrite. */
export type FileBlock = { path: string; content: string; malformed?: string };
/** One SEARCH/REPLACE pair, as lines. An empty `replace` deletes the lines. */
export type EditPair = { search: string[]; replace: string[] };
/** Changes to a file that exists: pairs applied in order, each against the result of the one before. */
export type EditBlock = { path: string; pairs: EditPair[]; malformed?: string };
export type Block = FileBlock | EditBlock;

export const isEdit = (b: Block): b is EditBlock => "pairs" in b;

const HEADER = /^=== FILE: (.+?) ===[ \t]*$/;
const END = /^=== END FILE ===[ \t]*$/;
const EDIT_HEADER = /^=== EDIT: (.+?) ===[ \t]*$/;
const EDIT_END = /^=== END EDIT ===[ \t]*$/;
const SEARCH = /^<{7} SEARCH[ \t]*$/;
const DIVIDER = /^={7}[ \t]*$/;
const REPLACE = /^>{7} REPLACE[ \t]*$/;

/**
 * Line scanner for FILE and EDIT blocks; every marker is a whole line. A FILE block is malformed (and never written)
 * when it holds a nested header, never closes, or is followed by a stray END line (the file's own content contained
 * the END marker). An EDIT block is malformed when its markers come out of order, a pair lacks `=======` or
 * `>>>>>>> REPLACE`, `=== END EDIT ===` comes inside a pair, it never closes, or it holds no pair. Inside a pair
 * every line is text, whatever it looks like, except the pair's own markers and `=== END EDIT ===`.
 */
export function parseBlocks(text: string): Block[] {
  // A reply written with CRLF line ends loses one trailing \r per line; an LF reply keeps its bytes.
  const crlf = text.includes("\r\n");
  const out: Block[] = [];
  let file: { lines: string[]; block: FileBlock } | null = null;
  let edit: { block: EditBlock; state: "between" | "search" | "replace" | "skip"; pair: EditPair } | null = null;
  let last: FileBlock | null = null;
  const openHeader = (l: string): boolean => {
    const h = HEADER.exec(l);
    const e = EDIT_HEADER.exec(l);
    if (h) {
      file = { lines: [], block: { path: h[1]!.trim(), content: "" } };
      out.push(file.block);
    } else if (e) {
      edit = { block: { path: e[1]!.trim(), pairs: [] }, state: "between", pair: { search: [], replace: [] } };
      out.push(edit.block);
    } else return false;
    last = null;
    return true;
  };
  const bad = (why: string) => {
    if (!edit!.block.malformed) edit!.block.malformed = why;
    edit!.state = "skip";
  };
  for (const line of text.split("\n")) {
    const l = line.replace(/\r$/, "");
    if (file) {
      const f: { lines: string[]; block: FileBlock } = file;
      if (END.test(l)) {
        f.block.content = f.lines.join("\n");
        last = f.block;
        file = null;
      } else if (HEADER.test(l) || EDIT_HEADER.test(l)) {
        f.block.malformed = `nested ${HEADER.test(l) ? "FILE" : "EDIT"} header inside a block`;
        f.block.content = f.lines.join("\n");
        file = null;
        openHeader(l);
      } else f.lines.push(crlf ? l : line);
      continue;
    }
    if (edit) {
      const e: { block: EditBlock; state: "between" | "search" | "replace" | "skip"; pair: EditPair } = edit;
      if (e.state === "between" || e.state === "skip") {
        if (EDIT_END.test(l)) {
          if (!e.block.malformed && e.block.pairs.length === 0) e.block.malformed = "no SEARCH/REPLACE pair in the EDIT block";
          edit = null;
        } else if (HEADER.test(l) || EDIT_HEADER.test(l)) {
          if (!e.block.malformed) e.block.malformed = "block never closed (no === END EDIT ===)";
          edit = null;
          openHeader(l);
        } else if (e.state === "skip") continue;
        else if (SEARCH.test(l)) {
          e.state = "search";
          e.pair = { search: [], replace: [] };
        } else if (DIVIDER.test(l)) bad("======= before <<<<<<< SEARCH");
        else if (REPLACE.test(l)) bad(">>>>>>> REPLACE before <<<<<<< SEARCH");
        // anything else between pairs is the model talking; it is ignored
        continue;
      }
      if (EDIT_END.test(l)) {
        bad("=== END EDIT === inside a SEARCH/REPLACE pair");
        edit = null;
      } else if (e.state === "search") {
        if (DIVIDER.test(l)) e.state = "replace";
        else if (REPLACE.test(l)) bad("missing ======= between SEARCH and REPLACE");
        else if (SEARCH.test(l)) bad("<<<<<<< SEARCH inside a SEARCH");
        else e.pair.search.push(l);
      } else {
        if (REPLACE.test(l)) {
          e.block.pairs.push(e.pair);
          e.state = "between";
        } else if (DIVIDER.test(l)) bad("a second ======= in one SEARCH/REPLACE pair");
        else if (SEARCH.test(l)) bad("missing >>>>>>> REPLACE before the next <<<<<<< SEARCH");
        else e.pair.replace.push(l);
      }
      continue;
    }
    if (openHeader(l)) continue;
    if (END.test(l) && last && !(last as FileBlock).malformed) {
      (last as FileBlock).malformed = "content contains the END FILE marker; block is ambiguous";
    }
  }
  if (file) (file as { block: FileBlock }).block.malformed = "block never closed";
  if (edit) {
    const e = edit as { block: EditBlock };
    if (!e.block.malformed) e.block.malformed = "block never closed (no === END EDIT ===)";
  }
  return out;
}

const normalise = (p: string) => posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "");

/** The protected directory a path runs through: `.git` at any depth, the pairloop dir at the top. */
const protectedDir = (rel: string): string | undefined => {
  const segs = rel.split("/").map((x) => x.toLowerCase());
  if (segs.includes(".git")) return ".git";
  if (segs[0] === DIR.toLowerCase()) return DIR;
  return undefined;
};
const outside = (rel: string) => rel === ".." || rel.startsWith("../") || rel.startsWith("..\\") || isAbsolute(rel);

/** Returns the normalised relative path, or a rejection reason. Pass no allow list to check only safety. */
export async function checkPath(root: string, raw: string, allowed?: Set<string>): Promise<{ path: string } | { reason: string }> {
  const slashed = raw.replace(/\\/g, "/");
  if (slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed) || isAbsolute(raw)) return { reason: "absolute path" };
  const path = normalise(slashed);
  if (path === ".." || path.startsWith("../") || outside(relative(root, resolve(root, path)))) {
    return { reason: "outside the project root" };
  }
  if (path === "" || path === ".") return { reason: "empty path" };
  const prot = protectedDir(path);
  if (prot) return { reason: `protected directory ${prot}/` };
  if (allowed && !allowed.has(path)) return { reason: "not in the allowed paths" };

  // Symlinks: the deepest existing ancestor must really live under the real root.
  const realRoot = await realpath(root);
  const target = resolve(root, path);
  let anc = target;
  for (;;) {
    try {
      await lstat(anc);
      break;
    } catch {
      anc = dirname(anc);
    }
  }
  if (anc === target && (await lstat(target)).isSymbolicLink()) return { reason: "target is a symlink" };
  const realTarget = join(await realpath(anc), relative(anc, target));
  const rel = relative(realRoot, realTarget).replace(/\\/g, "/");
  if (outside(rel)) return { reason: "resolves outside the project root through a symlink" };
  const viaLink = protectedDir(rel);
  if (viaLink) return { reason: `protected directory ${viaLink}/ (via symlink)` };
  return { path };
}

export type Rejected = { path: string; reason: string; search?: string };

/** The file's lines, whether it uses CRLF throughout, and whether it ends with a newline. */
function splitText(text: string): { lines: string[]; crlf: boolean } {
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  return { lines: (crlf ? text.replace(/\r\n/g, "\n") : text).split("\n"), crlf };
}

/** Where `search` matches `lines` (as whole lines), compared with `same`. */
function matches(lines: string[], search: string[], same: (a: string, b: string) => boolean): number[] {
  const at: number[] = [];
  for (let i = 0; i + search.length <= lines.length; i++) {
    if (search.every((s, j) => same(lines[i + j]!, s))) at.push(i);
  }
  return at;
}

/**
 * The file's text after one EDIT block's pairs, or why a pair can't apply. A SEARCH must match exactly one place;
 * when nothing matches exactly, trailing whitespace on each line is ignored once more, and nothing fuzzier.
 */
export function applyPairs(text: string, path: string, pairs: EditPair[]): { text: string } | Rejected {
  const { lines: start, crlf } = splitText(text);
  let lines = start;
  for (const pair of pairs) {
    const search = pair.search;
    const first = search.find((l) => l.trim()) ?? "";
    if (!search.some((l) => l.trim())) return { path, reason: `an empty SEARCH; copy the lines to change from ${path}`, search: first };
    let at = matches(lines, search, (a, b) => a === b);
    if (at.length === 0) at = matches(lines, search, (a, b) => a.trimEnd() === b.trimEnd());
    if (at.length === 0) return { path, reason: `the SEARCH text isn't in ${path}`, search: first };
    if (at.length > 1) return { path, reason: `the SEARCH text appears ${at.length} times in ${path}; include more surrounding lines`, search: first };
    lines = [...lines.slice(0, at[0]), ...pair.replace, ...lines.slice(at[0]! + search.length)];
  }
  const joined = lines.join("\n");
  return { text: crlf ? joined.replace(/\n/g, "\r\n") : joined };
}

/**
 * Applies one answer's blocks all or nothing. Every block's path goes through the same checks (`opts.first`, then
 * checkPath, the allowed paths and the caller's refusals), whether it is a FILE or an EDIT; blocks for one path apply in order; every
 * new content is worked out in memory first. Only when every block is valid is anything written, each file
 * atomically, keeping its mode and its trailing newline. Otherwise `written` is empty and `rejected` says why.
 */
export async function applyBlocks(
  root: string,
  blocks: Block[],
  allowedPaths: string[],
  refuse: Map<string, string> = new Map(),
  opts: { first?: (path: string) => string | undefined } = {},
): Promise<{ written: string[]; rejected: Rejected[] }> {
  const allowed = new Set(allowedPaths.map(normalise));
  const rejected: Rejected[] = [];
  // path → its content after the blocks so far, and what it was on disk
  const next = new Map<string, { content: string; old: { mode: number; endsNl: boolean } | null }>();
  for (const b of blocks) {
    // the caller's own refusal comes before any other (a workspace run's "not in a workspace member")
    const before = opts.first?.(b.path);
    if (before) {
      rejected.push({ path: b.path, reason: before });
      continue;
    }
    if (b.malformed) {
      rejected.push({ path: b.path, reason: b.malformed });
      continue;
    }
    const c = await checkPath(root, b.path, allowed);
    if ("reason" in c) {
      rejected.push({ path: b.path, reason: c.reason });
      continue;
    }
    const refused = refuse.get(c.path);
    if (refused) {
      rejected.push({ path: b.path, reason: refused });
      continue;
    }
    const target = join(root, c.path);
    let entry = next.get(c.path);
    if (!entry) {
      const st = await lstat(target).catch(() => null);
      const text = st?.isFile() ? await readFile(target, "utf8") : null;
      entry = { content: text ?? "", old: st?.isFile() ? { mode: st.mode, endsNl: text!.endsWith("\n") } : null };
      if (st && !st.isFile()) {
        rejected.push({ path: b.path, reason: "not a regular file" });
        continue;
      }
      if (isEdit(b) && !st) {
        rejected.push({ path: b.path, reason: `${c.path} doesn't exist; create it with a FILE block` });
        continue;
      }
    }
    if (isEdit(b)) {
      const r = applyPairs(entry.content, c.path, b.pairs);
      if ("reason" in r) {
        rejected.push(r);
        continue;
      }
      next.set(c.path, { ...entry, content: r.text });
    } else next.set(c.path, { ...entry, content: b.content });
  }
  if (rejected.length) return { written: [], rejected };

  const written: string[] = [];
  for (const [path, { content: text, old }] of next) {
    const target = join(root, path);
    const tmp = `${target}.pairloop-${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dirname(target), { recursive: true });
      // A new file ends with a newline; a rewrite ends with one when the original did.
      let content = text;
      const endsNl = old ? old.endsNl : true;
      if (endsNl && content !== "" && !content.endsWith("\n")) content += "\n";
      await writeFile(tmp, content);
      // A rewrite keeps the file's permission bits (an executable script stays executable).
      if (old) await chmod(tmp, old.mode & 0o7777);
      await rename(tmp, target);
      written.push(path);
    } catch (e) {
      await rm(tmp, { force: true });
      rejected.push({ path, reason: `write failed: ${(e as Error).message}` });
    }
  }
  return { written, rejected };
}
