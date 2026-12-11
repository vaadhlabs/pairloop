import { lstat, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { ignoredAmong, visibleFiles } from "../git/git.js";
import { splitMemberPath } from "../run/members.js";
import { checkPath, notUtf8, utf8Text } from "./editor.js";

/** Largest file (in characters) whose text is sent to a model endpoint. */
export const FILE_CAP = 200_000;
/** Most characters of file text in one prompt. */
export const TOTAL_CAP = 400_000;

/** One requested path after the checks: shown (`text`), a new file (`isNew`), or refused (`reason`). */
export type VisibleItem = {
  path: string;
  /** the text shown, for a file that passed every check */
  text?: string;
  /** why it wasn't shown, for a refused path */
  reason?: string;
  /** the path doesn't exist yet and no ignore rule covers it */
  isNew?: boolean;
  /** the editor prompt's section for this path */
  slot: string;
};

/** True when a directory on the way to `rel` (below root) is a symlink. */
async function viaSymlink(root: string, rel: string): Promise<boolean> {
  const segs = rel.split("/");
  let cur = root;
  for (const seg of segs.slice(0, -1)) {
    cur = join(cur, seg);
    const st = await lstat(cur).catch(() => null);
    if (!st) return false;
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

/**
 * The current text of every allowed path, so the model rewrites files it has seen. Only files git tracks,
 * or untracked ones it doesn't ignore, are ever read; an ignored path (`.env`) is named but never opened.
 * A path that doesn't exist is marked as a new file (unless a .gitignore rule would ignore it); a file over
 * FILE_CAP, one that would push the prompt past TOTAL_CAP, one whose bytes aren't UTF-8, or one that isn't a plain
 * file is named but not sent. Everything not shown ends up in `refuse`, so a block for it is rejected and it isn't listed as writable.
 */
export async function readVisibleFiles(
  root: string,
  paths: string[],
  /** characters already in the prompt, including any fixed text around the file sections */
  used: number,
  /** put before every path shown or returned: a workspace member's `<name>/`, so paths read from the working folder */
  prefix = "",
): Promise<VisibleFiles> {
  const visible = await visibleFiles(root);
  const out = (p: string) => prefix + p;
  let total = used;
  const parts: string[] = [];
  const texts = new Map<number, string>();
  // what each slot stands for, in step with `slots`
  const meta: Array<{ path: string; reason?: string; isNew?: boolean; shown?: boolean }> = [];
  const refuse = new Map<string, string>();
  const writable: string[] = [];
  const checked: Array<{ path: string; raw: string }> = [];
  for (const raw of paths) {
    const c = await checkPath(root, raw);
    if ("reason" in c) {
      parts.push(`### ${out(raw)}\n(not shown: ${c.reason})`);
      meta.push({ path: out(raw), reason: c.reason });
      total += out(raw).length + c.reason.length + 20;
      refuse.set(out(raw.replace(/\\/g, "/").replace(/^\.\//, "")), c.reason);
      continue;
    }
    checked.push({ path: c.path, raw });
  }
  const missing: string[] = [];
  const stats = new Map<string, Awaited<ReturnType<typeof lstat>> | null>();
  for (const { path } of checked) {
    const st = await lstat(join(root, path)).catch(() => null);
    stats.set(path, st);
    if (!st) missing.push(path);
  }
  const underLink = new Set<string>();
  for (const m of missing) if (await viaSymlink(root, m)) underLink.add(m);
  const { ignored: ignoredNew, unreachable } = await ignoredAmong(root, missing.filter((m) => !underLink.has(m)));
  for (const u of unreachable) underLink.add(u);
  // Notes for refused and new paths are all counted before any file is admitted, and every regular file keeps
  // room for its own refusal note until it is decided, so no later note can push the prompt past the cap.
  const slots: string[] = [...parts];
  const writableAt = new Map<number, string>();
  const pending: Array<{ path: string; slot: number; reserve: number }> = [];
  const refuseWith = (path: string, why: string, shown: string, slot: number) => {
    refuse.set(out(path), why);
    meta[slot] = { path: out(path), reason: why };
    slots[slot] = `### ${out(path)}\n${shown}`;
    total += out(path).length + shown.length + 8;
  };
  for (const { path } of checked) {
    const st = stats.get(path)!;
    const slot = slots.length;
    slots.push("");
    meta[slot] = { path: out(path) };
    if (!st) {
      if (underLink.has(path)) refuseWith(path, "under a symlinked directory", "(not shown: under a symlinked directory)", slot);
      else if (ignoredNew.has(path)) refuseWith(path, "ignored by git", "(not shown: ignored by git)", slot);
      else {
        writableAt.set(slot, out(path));
        meta[slot] = { path: out(path), isNew: true };
        const note = `### ${out(path)}\n(new file; it doesn't exist yet)`;
        slots[slot] = note;
        total += note.length + 2 + out(path).length + 1;
      }
      continue;
    }
    if (!visible.has(path)) {
      refuseWith(path, "ignored by git", "(not shown: ignored by git)", slot);
      continue;
    }
    if (!st.isFile()) {
      const why = "not a plain file, so it can't be edited here";
      refuseWith(path, why, `(${why})`, slot);
      continue;
    }
    // the longest refusal note a file can get is well under this
    const reserve = out(path).length + 300;
    total += reserve;
    pending.push({ path, slot, reserve });
  }
  for (const { path, slot, reserve } of pending) {
    total -= reserve;
    const st = stats.get(path)!;
    // a character is at most 4 bytes, so a file this big is over the cap without reading it
    if (st.size > FILE_CAP * 4) {
      const why = `over the ${FILE_CAP.toLocaleString("en-US")}-character limit, so it can't be edited here`;
      refuseWith(path, why, `(${st.size.toLocaleString("en-US")} bytes; ${why}. Don't send a block for it.)`, slot);
      continue;
    }
    const text = utf8Text(await readFile(join(root, path)));
    if (text === null) {
      // its text would be garbled in the prompt and in any rewrite, so it is named and never shown
      const why = notUtf8(out(path));
      refuseWith(path, why, `(${why}. Don't send a block for it.)`, slot);
      continue;
    }
    if (text.length > FILE_CAP) {
      const why = `over the ${FILE_CAP.toLocaleString("en-US")}-character limit, so it can't be edited here`;
      refuseWith(path, why, `(${text.length.toLocaleString("en-US")} characters; ${why}. Don't send a block for it.)`, slot);
      continue;
    }
    const shown = out(path);
    // the wrapper looks nothing like a SEARCH fence, so a model doesn't copy it into one
    const part = `### ${shown}\n\n--- begin ${shown} ---\n${text}${text.endsWith("\n") || !text ? "" : "\n"}--- end ${shown} ---`;
    // the whole block counts: its wrapper, the blank line between parts, and its line in the writable list
    if (total + part.length + 2 + shown.length + 1 > TOTAL_CAP) {
      refuseWith(path, "over the size limit", "(not shown: over the size limit. Don't send a block for it.)", slot);
      continue;
    }
    total += part.length + 2 + shown.length + 1;
    writableAt.set(slot, shown);
    meta[slot] = { path: shown, shown: true };
    texts.set(slot, text);
    slots[slot] = part;
  }
  writable.push(...[...writableAt.entries()].sort((x, y) => x[0] - y[0]).map(([, p]) => p));
  const items: VisibleItem[] = meta.map((m, i) => ({
    path: m.path,
    slot: slots[i]!,
    ...(m.shown ? { text: texts.get(i)! } : {}),
    ...(m.reason ? { reason: m.reason } : {}),
    ...(m.isNew ? { isNew: true } : {}),
  }));
  return { items, slots, refuse, writable, used: total };
}

/** What readVisibleFiles and readMemberFiles return; `used` is the prompt's size counted with everything shown. */
export type VisibleFiles = { items: VisibleItem[]; slots: string[]; refuse: Map<string, string>; writable: string[]; used: number };

/** Why a path from a workspace run's working folder isn't read: it isn't inside any member. */
export const NOT_A_MEMBER = "not in a workspace member";

/**
 * readVisibleFiles for a workspace run: paths start with a member's name and are read in that member's tree under
 * the same rules, one shared size budget across all of them. A path in no member (the top of the working folder,
 * `.pairloop`, `..`) is named but never opened. Shown and returned paths keep the member prefix.
 */
export async function readMemberFiles(
  members: ReadonlyArray<{ name: string; tree: string }>,
  paths: string[],
  used: number,
): Promise<VisibleFiles> {
  const res: VisibleFiles = { items: [], slots: [], refuse: new Map(), writable: [], used };
  const groups = new Map<string, string[]>();
  for (const raw of paths) {
    const at = splitMemberPath(members, raw);
    if (at) {
      groups.set(at.member.name, [...(groups.get(at.member.name) ?? []), at.rel]);
      continue;
    }
    const slot = `### ${raw}\n(not shown: ${NOT_A_MEMBER})`;
    res.items.push({ path: raw, reason: NOT_A_MEMBER, slot });
    res.slots.push(slot);
    res.refuse.set(posix.normalize(raw.replace(/\\/g, "/")).replace(/^\.\//, ""), NOT_A_MEMBER);
    res.used += raw.length + NOT_A_MEMBER.length + 20;
  }
  for (const m of members) {
    const rels = groups.get(m.name);
    if (!rels) continue;
    const r = await readVisibleFiles(m.tree, rels, res.used, `${m.name}/`);
    res.items.push(...r.items);
    res.slots.push(...r.slots);
    for (const [k, v] of r.refuse) res.refuse.set(k, v);
    res.writable.push(...r.writable);
    res.used = r.used;
  }
  return res;
}

