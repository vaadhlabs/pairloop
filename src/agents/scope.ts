import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { stderrLine } from "../loop/progress.js";
import type { AgentTask } from "./types.js";

export type ReadRoots = {
  /** Absolute folders, no trailing separator. */
  roots: string[];
  /** One line per link pairloop made that was left out, and why. */
  notes: string[];
};

/** True when `inner` is `outer` or below it. */
function within(outer: string, inner: string): boolean {
  const r = relative(outer, inner);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/**
 * The folders a claude-code agent may read in a workspace run: the working folder, as spelled and as the OS resolves
 * it (Claude Code's allow rules need both the requested and the resolved path to match), plus the real location of
 * each folder pairloop itself linked into a member tree (`RunMember.links`, from `worktree.link`). Symlinks that came
 * with the repo are never followed: a committed `docs -> ~` would otherwise pre-approve the user's home. A link is
 * also left out, with a note, when it is not a directory or when its target is `/`, the user's home, or a folder that
 * holds the working folder.
 */
export async function workspaceReadRoots(task: Pick<AgentTask, "cwd" | "members">, home: string = homedir()): Promise<ReadRoots> {
  const roots = new Set<string>([task.cwd]);
  const cwdReal = await realpath(task.cwd).catch(() => task.cwd);
  roots.add(cwdReal);
  const notes: string[] = [];
  const homeReal = await realpath(home).catch(() => resolve(home));
  for (const m of task.members ?? []) {
    for (const l of m.links ?? []) {
      const at = join(m.tree, l);
      const target = await realpath(at).catch(() => null);
      if (!target) continue;
      if (!(await stat(target).then((s) => s.isDirectory(), () => false))) continue;
      const root = resolve(sep);
      const bad =
        target === root || target === resolve(home) || target === homeReal || within(target, cwdReal) || within(target, task.cwd)
          ? "it is the filesystem root, your home folder, or a folder that holds the working folder"
          : null;
      if (bad) notes.push(`link ${m.name}/${l} -> ${target}: reads through it will be refused (${bad})`);
      else roots.add(target);
    }
  }
  return { roots: [...roots].map((r) => (r.length > 1 ? r.replace(/[\\/]+$/, "") : r)), notes };
}

export type ReadRuleSet = { rules: string[]; skipped: string[] };

/**
 * `Read(//abs/path/**)` rules for those roots. Syntax from Claude Code's permissions page
 * (https://code.claude.com/docs/en/permissions.md, "Read and Edit" > "How path patterns match"): rules use gitignore
 * patterns, `//path` is an absolute path from the filesystem root, `**` matches below it; on Windows `C:\Users\a`
 * is matched as `/c/Users/a`, so it is written `//c/Users/a`. The page says Read deny rules are applied to Grep and
 * Glob best-effort; it says nothing of allow rules, and `Grep(path)`/`Glob(path)` rules never match, so neither is
 * used. A root whose name holds a character that is glob, paren or comma syntax inside the pattern (or, on POSIX,
 * a backslash) is returned in `skipped` instead of escaped: a mis-parsed rule could widen, a missing one only refuses.
 */
export function readRules(roots: readonly string[], platform: NodeJS.Platform = process.platform): ReadRuleSet {
  const rules: string[] = [];
  const skipped: string[] = [];
  for (const r of roots) {
    let abs: string;
    if (platform === "win32") {
      const m = /^([A-Za-z]):[\\/](.*)$/.exec(r);
      if (!m) { skipped.push(r); continue; } // UNC and other forms: not written
      abs = `${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
    } else abs = r.replace(/^\/+/, "");
    if (/[(),*?[\]]/.test(abs) || (platform !== "win32" && abs.includes("\\"))) { skipped.push(r); continue; }
    rules.push(abs === "" ? "Read(//**)" : `Read(//${abs.replace(/\/+$/, "")}/**)`);
  }
  return { rules, skipped };
}

const MAX_RUNS = 50;
const warned = new Map<string, Set<string>>();
/** One stderr line per distinct message per run (keyed by its run folder), so a run's many agent calls don't repeat it but the next run in the same process warns again. The oldest runs are forgotten past MAX_RUNS. */
export function warnOnce(runDir: string, line: string): void {
  let seen = warned.get(runDir);
  if (!seen) {
    seen = new Set();
    warned.set(runDir, seen);
    if (warned.size > MAX_RUNS) warned.delete(warned.keys().next().value as string);
  }
  if (seen.has(line)) return;
  seen.add(line);
  stderrLine(`pairloop: warning: ${line}`);
}
