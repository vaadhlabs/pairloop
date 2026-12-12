import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { DIR, NAME } from "../constants.js";
import { runCost } from "../cost/summary.js";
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

/** When a run folder was made, from its name (`20261211-093000-ab12`, local time); 0 when the name isn't one. */
function folderTime(name: string): number {
  const m = /^(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)/.exec(name);
  return m ? new Date(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!).getTime() : 0;
}

/** A run as the list shows it: its status, or its folder name when status.json can't be read as one. */
type Listed = { name: string; status: Status | null; at: number };

/**
 * The lines `pairloop runs` prints for the runs in a state folder (`.pairloop`, or a workspace's): newest first, one
 * per run with its id, state, age, whether it worked in a worktree, its list-price cost (`-` when none was reported) and its prompt's first line. The last RECENT
 * unless `all`. A run folder without a status yet (one being made) is left out; one whose status.json is corrupt,
 * or has no string id or state, is listed as unreadable, in its place by the time in its folder's name.
 */
export async function runsText(state: string, opts: { all?: boolean; now?: number; workspace?: string } = {}): Promise<string[]> {
  const names = await readdir(join(state, "runs")).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [] as string[];
    throw e;
  });
  const runs: Listed[] = [];
  for (const name of names) {
    let s: Status;
    try {
      s = await readStatus(runDirIn(state, name));
    } catch (e) {
      // a run being made has no status.json yet
      if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      runs.push({ name, status: null, at: folderTime(name) });
      continue;
    }
    const ok = s !== null && typeof s === "object" && typeof s.id === "string" && typeof s.state === "string";
    runs.push(ok ? { name, status: s, at: Date.parse(s.started_at) || folderTime(name) } : { name, status: null, at: folderTime(name) });
  }
  if (!runs.length) return [`no runs yet; start one with ${NAME} "<what to build>"`];
  runs.sort((a, b) => b.at - a.at || (a.name < b.name ? 1 : -1));
  const now = opts.now ?? Date.now();
  const shown = opts.all ? runs : runs.slice(0, RECENT);
  const lines = await Promise.all(shown.map(async ({ name, status: s, at }) => {
    if (!s) return `${name}  unreadable status.json`;
    // a running run's saved cost is from an earlier stop; its log is current
    const list = (await runCost(runDirIn(state, name), s.state === "running" ? undefined : s.cost).catch(() => null))?.listUsd;
    const cost = typeof list === "number" ? `$${list.toFixed(2)}` : "-";
    const head = `${s.id}  ${s.state.padEnd(11)}  ${age(now - at).padStart(7)}  ${s.worktree !== undefined ? "worktree" : "in place"}  ${cost.padStart(7)}  `;
    return head + firstLine(typeof s.prompt === "string" ? s.prompt : "", Math.max(10, WIDTH - head.length));
  }));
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
