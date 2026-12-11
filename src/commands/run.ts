import { readFile } from "node:fs/promises";
import { NAME } from "../constants.js";
import { diffStatSince, hasRef } from "../git/git.js";
import { runLoop, type LoopResult } from "../loop/orchestrator.js";
import { latestRun, latestRunIn } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { runTreeAlive } from "../worktree/tree.js";
import { consoleProgress, guard, runLogPath, withInterrupt } from "./common.js";

/**
 * What the run changed since its start snapshot, as the CLI and the MCP result show it; null without a start
 * snapshot. pairloop's own files are left out of the diff. A worktree run is measured in its worktree.
 */
export async function filesChangedText(root: string, result: LoopResult): Promise<string | null> {
  if (result.status.members) return membersChangedText(result);
  const ref = result.status.snapshots.start;
  if (!ref || !(await hasRef(root, ref))) return null;
  const { worktree, links } = result.status;
  if (worktree !== undefined && !(await runTreeAlive(worktree))) return null;
  const stat = await diffStatSince(worktree ?? root, ref, links);
  return stat ? `Files changed:\n${stat}` : "Files changed: none";
}

/** filesChangedText for a workspace run: each member's changes under its name; null when no member tree is left. */
async function membersChangedText(result: LoopResult): Promise<string | null> {
  const parts: string[] = [];
  let seen = false;
  for (const m of result.status.members ?? []) {
    const ref = m.snapshots.start;
    if (!ref || !(await runTreeAlive(m.worktree)) || !(await hasRef(m.worktree, ref))) continue;
    seen = true;
    const stat = await diffStatSince(m.worktree, ref, m.links);
    if (stat) parts.push(`${m.name}:\n${stat}`);
  }
  if (!seen) return null;
  return parts.length ? `Files changed:\n${parts.join("\n")}` : "Files changed: none";
}

/** The loop's own log callback already prints the summary; this adds the file list and picks the exit code. */
export async function finish(root: string, result: LoopResult): Promise<number> {
  const files = await filesChangedText(root, result);
  if (files) console.log(files);
  return result.exitCode;
}

const COMMANDS = ["init", "run", "runs", "doctor", "status", "resume", "restore", "install", "ui", "mcp", "queue"];

function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

/** A one-word prompt is almost always a mistyped command; it must never start a paid run. */
export function oneWordProblem(prompt: string): string | null {
  const text = prompt.trim();
  if (/\s/.test(text)) return null;
  const near = COMMANDS.find((c) => distance(text.toLowerCase(), c) <= 2);
  return near
    ? `did you mean "${NAME} ${near}"?`
    : `a prompt needs more than one word, e.g. ${NAME} "add a health check endpoint"`;
}

export async function runCommand(root: string, prompt: string, opts: { fromFile?: boolean; worktree?: boolean; workspace?: Workspace } = {}): Promise<number> {
  if (!prompt.trim()) {
    console.error(`usage: ${NAME} "<what to build>"   or   ${NAME} run -f prompt.md`);
    return 1;
  }
  const problem = opts.fromFile ? null : oneWordProblem(prompt);
  if (problem) {
    console.error(problem);
    return 1;
  }
  const ws = opts.workspace;
  const latest = () => (ws ? latestRunIn(ws.stateDir) : latestRun(root));
  const before = await latest().catch(() => null);
  return guard(
    async () =>
      finish(
        root,
        await withInterrupt((signal) =>
          runLoop(root, prompt, { signal, log: (m) => console.log(m), progress: consoleProgress(), ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}), ...(ws ? { workspace: ws } : {}) }),
        ),
      ),
    async () => {
      const after = await latest();
      return after && after !== before ? runLogPath(after, ws) : null;
    },
  );
}

/** `pairloop run [prompt...] [-f file]`: the file's text first, then any words on the command line. */
export async function promptFrom(words: string[], file?: string): Promise<string> {
  const parts: string[] = [];
  if (file) {
    try {
      parts.push(await readFile(file, "utf8"));
    } catch (e) {
      throw new Error(`can't read ${file}: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : (e as Error).message}`);
    }
  }
  if (words.length) parts.push(words.join(" "));
  return parts.join("\n\n");
}
