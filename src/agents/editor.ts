import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { DIR } from "../constants.js";

/** A whole file: required for a new file, allowed for a rewrite. */
export type FileBlock = { path: string; content: string; malformed?: string };
/** One SEARCH/REPLACE pair, as lines. An empty `replace` deletes the lines. `fence` is how many `<`, `=` and `>` its markers have. */
export type EditPair = { search: string[]; replace: string[]; fence: number };
/** Changes to a file that exists: pairs applied in order, each against the result of the one before. */
export type EditBlock = { path: string; pairs: EditPair[]; malformed?: string };
export type Block = FileBlock | EditBlock;

export const isEdit = (b: Block): b is EditBlock => "pairs" in b;

const HEADER = /^=== FILE: (.+?) ===[ \t]*$/;
const END = /^=== END FILE ===[ \t]*$/;
const EDIT_HEADER = /^=== EDIT: (.+?) ===[ \t]*$/;
const EDIT_END = /^=== END EDIT ===[ \t]*$/;
/** A pair opens with a run of 7 or more `<`; its divider and its REPLACE line use a run of the same length. */
const SEARCH = /^(<{7,}) SEARCH[ \t]*$/;
const ANY_DIVIDER = /^={7,}[ \t]*$/;
const ANY_REPLACE = /^>{7,} REPLACE[ \t]*$/;
const fence = (n: number) => ({
  search: new RegExp(`^<{${n}} SEARCH[ \\t]*$`),
  divider: new RegExp(`^={${n}}[ \\t]*$`),
  replace: new RegExp(`^>{${n}} REPLACE[ \\t]*$`),
});
type Fence = ReturnType<typeof fence>;

/**
 * Line scanner for FILE and EDIT blocks; every marker is a whole line. A FILE block is malformed (and never written)
 * when it holds a nested FILE header, never closes, or is followed by a stray END line (the file's own content
 * contained the END marker); inside it, an EDIT header is content. An EDIT block is malformed when its markers come
 * out of order, a pair lacks its divider or REPLACE line, a pair or the block never closes, or it holds no pair.
 *
 * A pair opens with N ≥ 7 `<` and ` SEARCH`; its divider is exactly N `=` and it closes with exactly N `>` and
 * ` REPLACE`. Inside a pair every other line is text, whatever it looks like: markers of another length, FILE and
 * EDIT headers, `=== END EDIT ===`. So a model editing text full of 7-character markers uses a longer fence.
 *
 * One slip is forgiven: a pair that never closes, past its divider, followed by its block's own `=== END EDIT ===`
 * (the last one before the next block header, or the end of the answer). That line then closes the pair and the
 * block, as the model meant. A pair that does close keeps the rule above: END EDIT inside it is text.
 */
export function parseBlocks(text: string): Block[] {
  const lines = text.split("\n");
  const closeAt = new Set<number>();
  for (;;) {
    const { out, open } = scanBlocks(lines, text.includes("\r\n"), closeAt);
    const at = open ? forgivenEnd(lines, open.divider) : null;
    if (at === null || closeAt.has(at)) return out;
    closeAt.add(at);
  }
}

/**
 * Where a pair that never closed is taken to end: the last `=== END EDIT ===` after its divider and before the next
 * FILE or EDIT header (or the end of the answer); null when there is none, or the pair has no divider.
 */
function forgivenEnd(lines: string[], divider: number | null): number | null {
  if (divider === null) return null;
  let at: number | null = null;
  for (let i = divider + 1; i < lines.length; i++) {
    const l = lines[i]!.replace(/\r$/, "");
    if (HEADER.test(l) || EDIT_HEADER.test(l)) break;
    if (EDIT_END.test(l)) at = i;
  }
  return at;
}

/**
 * parseBlocks' scanner. A line whose index is in `closeAt` is an END EDIT that closes a pair left open; `open` names
 * the pair the answer ended inside, with its divider's line (null before the divider).
 */
function scanBlocks(lines: string[], crlf: boolean, closeAt: ReadonlySet<number>): { out: Block[]; open: { divider: number | null } | null } {
  // A reply written with CRLF line ends loses one trailing \r per line; an LF reply keeps its bytes.
  const out: Block[] = [];
  let divider: number | null = null;
  type Edit = { block: EditBlock; state: "between" | "search" | "replace" | "skip"; pair: EditPair; fence: Fence };
  let file: { lines: string[]; block: FileBlock } | null = null;
  let edit: Edit | null = null;
  let last: FileBlock | null = null;
  const openHeader = (l: string): boolean => {
    const h = HEADER.exec(l);
    const e = EDIT_HEADER.exec(l);
    if (h) {
      file = { lines: [], block: { path: h[1]!.trim(), content: "" } };
      out.push(file.block);
    } else if (e) {
      edit = { block: { path: e[1]!.trim(), pairs: [] }, state: "between", pair: { search: [], replace: [], fence: 7 }, fence: fence(7) };
      out.push(edit.block);
    } else return false;
    last = null;
    return true;
  };
  const bad = (why: string) => {
    if (!edit!.block.malformed) edit!.block.malformed = why;
    edit!.state = "skip";
  };
  for (const [i, line] of lines.entries()) {
    const l = line.replace(/\r$/, "");
    if (file) {
      const f: { lines: string[]; block: FileBlock } = file;
      if (END.test(l)) {
        f.block.content = f.lines.join("\n");
        last = f.block;
        file = null;
      } else if (HEADER.test(l)) {
        f.block.malformed = "nested FILE header inside a block";
        f.block.content = f.lines.join("\n");
        file = null;
        openHeader(l);
      } else f.lines.push(crlf ? l : line);
      continue;
    }
    if (edit) {
      const e: Edit = edit;
      if (e.state === "between" || e.state === "skip") {
        const open = SEARCH.exec(l);
        if (EDIT_END.test(l)) {
          if (!e.block.malformed && e.block.pairs.length === 0) e.block.malformed = "no SEARCH/REPLACE pair in the EDIT block";
          edit = null;
        } else if (HEADER.test(l) || EDIT_HEADER.test(l)) {
          if (!e.block.malformed) e.block.malformed = "block never closed (no === END EDIT ===)";
          edit = null;
          openHeader(l);
        } else if (e.state === "skip") continue;
        else if (open) {
          e.state = "search";
          e.pair = { search: [], replace: [], fence: open[1]!.length };
          e.fence = fence(open[1]!.length);
          divider = null;
        } else if (ANY_DIVIDER.test(l)) bad("======= before <<<<<<< SEARCH");
        else if (ANY_REPLACE.test(l)) bad(">>>>>>> REPLACE before <<<<<<< SEARCH");
        // anything else between pairs is the model talking; it is ignored
        continue;
      }
      // inside a pair only the pair's own markers count
      const f = e.fence;
      if (e.state === "search") {
        if (f.divider.test(l)) {
          e.state = "replace";
          divider = i;
        }
        else if (f.replace.test(l)) bad("missing ======= between SEARCH and REPLACE");
        else if (f.search.test(l)) bad("<<<<<<< SEARCH inside a SEARCH");
        else e.pair.search.push(l);
      } else {
        if (f.replace.test(l)) {
          e.block.pairs.push(e.pair);
          e.state = "between";
        } else if (closeAt.has(i)) {
          // the forgiven slip: this END EDIT closes the pair and the block
          e.block.pairs.push(e.pair);
          edit = null;
        } else if (f.divider.test(l)) bad("a second ======= in one SEARCH/REPLACE pair");
        else if (f.search.test(l)) bad("missing >>>>>>> REPLACE before the next <<<<<<< SEARCH");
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
  let open: { divider: number | null } | null = null;
  if (edit) {
    const e = edit as Edit;
    if (e.state === "search" || e.state === "replace") open = { divider: e.state === "replace" ? divider : null };
    if (!e.block.malformed) {
      e.block.malformed = open
        ? "a SEARCH/REPLACE pair never closed (no >>>>>>> REPLACE before the end of the answer)"
        : "block never closed (no === END EDIT ===)";
    }
  }
  return { out, open };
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

/** The text of a file's bytes, or null when they aren't UTF-8 that reads back to exactly the same bytes. */
export function utf8Text(bytes: Buffer): string | null {
  const text = bytes.toString("utf8");
  return Buffer.from(text, "utf8").equals(bytes) ? text : null;
}

/** Why a file whose bytes aren't UTF-8 is refused, for an EDIT or a FILE block alike. */
export const notUtf8 = (path: string) => `${path} isn't UTF-8 text, so it can't be edited here`;

/** A file as lines without their `\r`, and which lines had one, so each line keeps its own ending. */
type Lines = { text: string[]; cr: boolean[] };

function splitLines(text: string): Lines {
  const raw = text.split("\n");
  return { text: raw.map((l) => l.replace(/\r$/, "")), cr: raw.map((l) => l.endsWith("\r")) };
}

const joinLines = (l: Lines) => l.text.map((t, i) => (l.cr[i] ? `${t}\r` : t)).join("\n");

/** Where `search` matches `lines` (as whole lines), compared with `same`. */
function matches(lines: string[], search: string[], same: (a: string, b: string) => boolean): number[] {
  const at: number[] = [];
  for (let i = 0; i + search.length <= lines.length; i++) {
    if (search.every((s, j) => same(lines[i + j]!, s))) at.push(i);
  }
  return at;
}
const exact = (a: string, b: string) => a === b;
const loose = (a: string, b: string) => a.trimEnd() === b.trimEnd();

/**
 * The file's text after one EDIT block's pairs, and every pair that couldn't apply. A SEARCH must match exactly
 * one place, ignoring each line's `\r`; when nothing matches exactly, trailing whitespace is ignored once more, and
 * nothing fuzzier. A SEARCH that matches once exactly but more than once without trailing whitespace is ambiguous.
 * A failed pair is skipped and the next is checked against the text so far. A pair is refused when the file has a whole
 * line equal to that pair's OPEN or CLOSE marker, since a REPLACE holding them would have been split into two pairs. The last replacement line keeps the ending of the last line it replaces,
 * the others the ending of the line in their place; added lines take the ending most of the file's lines have.
 * `original` is the file as it is on disk, to tell when an earlier pair in the answer made the copy that makes a
 * SEARCH ambiguous.
 */
export function applyPairs(text: string, path: string, pairs: EditPair[], original = text): { text: string; rejected: Rejected[] } {
  const lines = splitLines(text);
  // every line but the last is followed by \n; the usual ending is the one most of those have
  const ends = lines.cr.slice(0, -1);
  const crlf = ends.filter(Boolean).length > ends.length / 2;
  const disk = splitLines(original).text;
  const rejected: Rejected[] = [];
  for (const pair of pairs) {
    const search = pair.search;
    const first = search.find((l) => l.trim()) ?? "";
    const fail = (reason: string) => rejected.push({ path, reason, search: first });
    if (!first) {
      fail(`an empty SEARCH; copy the lines to change from ${path}`);
      continue;
    }
    const same = matches(lines.text, search, exact);
    const near = matches(lines.text, search, loose);
    // one exact match is still ambiguous when trailing whitespace hides another
    if (same.length > 1 || near.length > 1) {
      const strict = same.length > 1;
      const n = strict ? same.length : near.length;
      const copied = matches(disk, search, strict ? exact : loose).length < n ? " (an earlier pair in this answer made a copy of it)" : "";
      fail(`the SEARCH text appears ${n} times in ${path}${strict ? "" : " when trailing spaces are ignored"}${copied}; include more surrounding lines`);
      continue;
    }
    const at = same[0] ?? near[0];
    if (at === undefined) {
      fail(`the SEARCH text isn't in ${path}`);
      continue;
    }
    // a REPLACE that holds this pair's own markers is split by the parser into two pairs, and a parsed pair can't
    // show it, so the file is the tell: a whole line equal to this pair's OPEN or CLOSE marker anywhere in it (a bare
    // divider, like a setext underline, or a merge-conflict `<<<<<<< HEAD`, is not one) means the answer is suspect
    const open = `${"<".repeat(pair.fence)} SEARCH`;
    const close = `${">".repeat(pair.fence)} REPLACE`;
    if (lines.text.some((l) => l === open || l === close)) {
      fail(`${path} contains a line that matches this pair's markers; use a longer fence`);
      continue;
    }
    // the last line keeps the ending of the last line it replaces (none, at the end of a file without a final
    // newline); lines before it keep their own, and lines added before it take the usual one
    const lastCr = lines.cr[at + search.length - 1]!;
    const cr = pair.replace.map((_, j) => (j === pair.replace.length - 1 ? lastCr : j < search.length - 1 ? lines.cr[at + j]! : crlf));
    const toEnd = at + search.length === lines.text.length;
    lines.text.splice(at, search.length, ...pair.replace);
    lines.cr.splice(at, search.length, ...cr);
    // deleting the last lines makes the line before them the last one, and it takes their ending
    if (!pair.replace.length && toEnd && at > 0) lines.cr[at - 1] = lastCr;
  }
  return { text: joinLines(lines), rejected };
}

/**
 * Applies one answer's blocks all or nothing. Every block's path goes through the same checks (`opts.first`, then
 * checkPath, the allowed paths and the caller's refusals), whether it is a FILE or an EDIT; blocks for one path
 * apply in order, and every pair of every block is checked, so `rejected` lists every failure. Once a block for a
 * path fails, later blocks for it are not checked. Every new content is worked out in memory first, and a file
 * whose bytes aren't UTF-8 is refused.
 *
 * Only when every block is valid is anything written: every file to a temp file beside it first, keeping its mode
 * and its trailing newline, and only when all of those are written are they renamed into place. A temp write that
 * fails removes the temp files and writes nothing. A rename that fails (rare) stops there: `written` names exactly
 * the files already replaced. Write failures come back in `failed`, apart from `rejected`: they are local problems,
 * not the model's to fix.
 */
export async function applyBlocks(
  root: string,
  blocks: Block[],
  allowedPaths: string[],
  refuse: Map<string, string> = new Map(),
  opts: { first?: (path: string) => string | undefined } = {},
): Promise<{ written: string[]; rejected: Rejected[]; failed: Rejected[] }> {
  const allowed = new Set(allowedPaths.map(normalise));
  const rejected: Rejected[] = [];
  // path → its content after the blocks so far, and what it was on disk
  const next = new Map<string, { content: string; disk: string; old: { mode: number; endsNl: boolean } | null }>();
  // paths with a failed block: their later blocks are not checked
  const broken = new Set<string>();
  for (const b of blocks) {
    const key = normalise(b.path);
    const reject = (r: Rejected, path = key) => {
      rejected.push(r);
      broken.add(path);
    };
    if (broken.has(key)) {
      rejected.push({ path: b.path, reason: "not checked: an earlier block for this path failed" });
      continue;
    }
    // the caller's own refusal comes before any other (a workspace run's "not in a workspace member")
    const before = opts.first?.(b.path);
    if (before) {
      reject({ path: b.path, reason: before });
      continue;
    }
    if (b.malformed) {
      reject({ path: b.path, reason: b.malformed });
      continue;
    }
    const c = await checkPath(root, b.path, allowed);
    if ("reason" in c) {
      reject({ path: b.path, reason: c.reason });
      continue;
    }
    if (broken.has(c.path)) {
      rejected.push({ path: b.path, reason: "not checked: an earlier block for this path failed" });
      continue;
    }
    const refused = refuse.get(c.path);
    if (refused) {
      reject({ path: b.path, reason: refused }, c.path);
      continue;
    }
    const target = join(root, c.path);
    let entry = next.get(c.path);
    if (!entry) {
      const st = await lstat(target).catch(() => null);
      if (st && !st.isFile()) {
        reject({ path: b.path, reason: "not a regular file" }, c.path);
        continue;
      }
      if (isEdit(b) && !st) {
        reject({ path: b.path, reason: `${c.path} doesn't exist; create it with a FILE block` }, c.path);
        continue;
      }
      const text = st ? utf8Text(await readFile(target)) : "";
      if (text === null) {
        reject({ path: b.path, reason: notUtf8(c.path) }, c.path);
        continue;
      }
      entry = { content: text, disk: text, old: st ? { mode: st.mode, endsNl: text.endsWith("\n") } : null };
    }
    if (isEdit(b)) {
      const r = applyPairs(entry.content, c.path, b.pairs, entry.disk);
      if (r.rejected.length) {
        for (const x of r.rejected) reject(x, c.path);
        continue;
      }
      next.set(c.path, { ...entry, content: r.text });
    } else next.set(c.path, { ...entry, content: b.content });
  }
  if (rejected.length) return { written: [], rejected, failed: [] };
  return writeAll(root, next);
}

/** Writes every file to a temp file, then renames them all into place; see applyBlocks. */
async function writeAll(
  root: string,
  next: Map<string, { content: string; old: { mode: number; endsNl: boolean } | null }>,
): Promise<{ written: string[]; rejected: Rejected[]; failed: Rejected[] }> {
  const temps: Array<{ path: string; tmp: string; target: string }> = [];
  const failed: Rejected[] = [];
  for (const [path, { content: text, old }] of next) {
    const target = join(root, path);
    const tmp = `${target}.pairloop-${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dirname(target), { recursive: true });
      // A new file ends with a newline; a rewrite ends with one when the original did.
      let content = text;
      const endsNl = old ? old.endsNl : true;
      if (endsNl && content !== "" && !content.endsWith("\n")) content += "\n";
      temps.push({ path, tmp, target });
      await writeFile(tmp, content);
      // A rewrite keeps the file's permission bits (an executable script stays executable).
      if (old) await chmod(tmp, old.mode & 0o7777);
    } catch (e) {
      failed.push({ path, reason: `write failed: ${(e as Error).message}` });
      break;
    }
  }
  const cleanUp = (from: number) => Promise.all(temps.slice(from).map((t) => rm(t.tmp, { force: true })));
  if (failed.length) {
    await cleanUp(0);
    return { written: [], rejected: [], failed };
  }
  const written: string[] = [];
  for (const [i, t] of temps.entries()) {
    try {
      await rename(t.tmp, t.target);
      written.push(t.path);
    } catch (e) {
      failed.push({ path: t.path, reason: `write failed: ${(e as Error).message}` });
      for (const rest of temps.slice(i + 1)) failed.push({ path: rest.path, reason: "not written: an earlier file couldn't be replaced" });
      await cleanUp(i);
      break;
    }
  }
  return { written, rejected: [], failed };
}
