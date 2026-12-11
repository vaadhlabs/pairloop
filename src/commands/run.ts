import { readFile } from "node:fs/promises";
import { NAME } from "../constants.js";
import { runLoop } from "../loop/orchestrator.js";
import { latestRun, latestRunIn } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { consoleProgress, guard, runLogPath, withInterrupt } from "./common.js";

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

export async function runCommand(
  root: string,
  prompt: string,
  opts: { fromFile?: boolean; worktree?: boolean; allowFailingTests?: boolean; workspace?: Workspace } = {},
): Promise<number> {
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
      (
        await withInterrupt((signal) =>
          runLoop(root, prompt, { signal, log: (m) => console.log(m), progress: consoleProgress(), filesChanged: true, ...(opts.worktree !== undefined ? { worktree: opts.worktree } : {}), ...(opts.allowFailingTests ? { allowFailingTests: true } : {}), ...(ws ? { workspace: ws } : {}) }),
        )
      ).exitCode,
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
