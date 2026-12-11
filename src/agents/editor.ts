import { chmod, lstat, mkdir, readFile, realpath, rename, writeFile, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { DIR } from "../constants.js";

export type FileBlock = { path: string; content: string; malformed?: string };

const HEADER = /^=== FILE: (.+?) ===[ \t]*$/;
const END = /^=== END FILE ===[ \t]*$/;

/**
 * Line scanner. A block is malformed (and never written) when it holds a nested FILE header,
 * never closes, or is followed by a stray END line (the file's own content contained the END marker).
 */
export function parseFileBlocks(text: string): FileBlock[] {
  // A reply written with CRLF line ends loses one trailing \r per line; an LF reply keeps its bytes.
  const crlf = text.includes("\r\n");
  const out: FileBlock[] = [];
  let open: { path: string; lines: string[]; block: FileBlock } | null = null;
  let last: FileBlock | null = null;
  for (const line of text.split("\n")) {
    const l = line.replace(/\r$/, "");
    const h = HEADER.exec(l);
    if (open) {
      if (END.test(l)) {
        open.block.content = open.lines.join("\n");
        last = open.block;
        open = null;
      } else if (h) {
        open.block.malformed = "nested FILE header inside a block";
        open.block.content = open.lines.join("\n");
        open = { path: h[1]!.trim(), lines: [], block: { path: h[1]!.trim(), content: "" } };
        out.push(open.block);
        last = null;
      } else open.lines.push(crlf ? l : line);
    } else if (h) {
      open = { path: h[1]!.trim(), lines: [], block: { path: h[1]!.trim(), content: "" } };
      out.push(open.block);
      last = null;
    } else if (END.test(l) && last && !last.malformed) {
      last.malformed = "content contains the END FILE marker; block is ambiguous";
    }
  }
  if (open) open.block.malformed = "block never closed";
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

export async function applyFileBlocks(
  root: string,
  blocks: FileBlock[],
  allowedPaths: string[],
  refuse: Map<string, string> = new Map(),
): Promise<{ written: string[]; rejected: Array<{ path: string; reason: string }> }> {
  const allowed = new Set(allowedPaths.map(normalise));
  const written: string[] = [];
  const rejected: Array<{ path: string; reason: string }> = [];
  for (const b of blocks) {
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
    const tmp = `${target}.pairloop-${randomBytes(4).toString("hex")}.tmp`;
    try {
      await mkdir(dirname(target), { recursive: true });
      const old = await lstat(target).catch(() => null);
      // A new file ends with a newline; a rewrite ends with one when the original did.
      let content = b.content;
      const endsNl = old?.isFile() ? (await readFile(target, "utf8")).endsWith("\n") : !old;
      if (endsNl && content !== "" && !content.endsWith("\n")) content += "\n";
      await writeFile(tmp, content);
      // A rewrite keeps the file's permission bits (an executable script stays executable).
      if (old?.isFile()) await chmod(tmp, old.mode & 0o7777);
      await rename(tmp, target);
      written.push(c.path);
    } catch (e) {
      await rm(tmp, { force: true });
      rejected.push({ path: b.path, reason: `write failed: ${(e as Error).message}` });
    }
  }
  return { written, rejected };
}
