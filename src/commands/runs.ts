import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DIR, NAME } from "../constants.js";
import { readStatus, runDirIn, type Status } from "../run/store.js";
import { workspaceArg } from "../util/shell.js";
import type { Workspace } from "../workspace/file.js";
import { guard } from "./common.js";

/** How many runs `pairloop runs` shows without --all. */
export const RECENT = 20;
/** The widest a line gets, so a list reads in a normal terminal. */
const WIDTH = 100;

/** `30s ago`, `5m ago`, `3h ago`, `2d ago`. */
function age(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 48 * 3600) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** A prompt's first line, cut with … to `width`. */
function firstLine(prompt: string, width: number): string {
  const line = (prompt.trim().split(/\r?\n/)[0] ?? "").trim();
  return line.length > width ? `${line.slice(0, width - 1)}…` : line;
}

/**
 * The lines `pairloop runs` prints for the runs in a state folder (`.pairloop`, or a workspace's): newest first, one
 * per run with its id, state, age, whether it worked in a worktree and its prompt's first line. The last RECENT
 * unless `all`. A run folder without a status yet (one being made) is left out.
 */
export async function runsText(state: string, opts: { all?: boolean; now?: number; workspace?: string } = {}): Promise<string[]> {
  const names = await readdir(join(state, "runs")).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  const runs: Status[] = [];
  for (const name of names) {
    const s = await readStatus(runDirIn(state, name)).catch(() => null);
    if (s) runs.push(s);
  }
  if (!runs.length) return [`no runs yet; start one with ${NAME} "<what to build>"`];
  const when = (s: Status) => Date.parse(s.started_at) || 0;
  runs.sort((a, b) => when(b) - when(a) || (a.id < b.id ? 1 : -1));
  const now = opts.now ?? Date.now();
  const shown = opts.all ? runs : runs.slice(0, RECENT);
  const lines = shown.map((s) => {
    const head = `${s.id}  ${s.state.padEnd(11)}  ${age(now - when(s)).padStart(7)}  ${s.worktree !== undefined ? "worktree" : "in place"}  `;
    return head + firstLine(s.prompt ?? "", Math.max(10, WIDTH - head.length));
  });
  const rest = runs.length - shown.length;
  if (rest > 0) lines.push(`${rest} older run${rest === 1 ? "" : "s"}: ${NAME} runs --all${workspaceArg(opts.workspace)}`);
  return lines;
}

/** `pairloop runs [--all]`: the project's runs, or the workspace's with --workspace. */
export async function runsCommand(root: string, opts: { all?: boolean } = {}, ws?: Workspace): Promise<number> {
  return guard(async () => {
    const state = ws ? ws.stateDir : join(root, DIR);
    for (const line of await runsText(state, { ...(opts.all ? { all: true } : {}), ...(ws ? { workspace: ws.file } : {}) })) console.log(line);
    return 0;
  });
}
