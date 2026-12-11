import { readdir } from "node:fs/promises";
import { posix } from "node:path";
import { DIR } from "../constants.js";
import { commitOf, diffSince, patchSince, restore, snapshot } from "../git/git.js";
import type { Status } from "./store.js";

/**
 * One repo a run works in. A single-repo run has one member named "" whose paths carry no prefix; a workspace run
 * has one per member repo, in folder order, and paths in the working folder start with the member's name.
 */
export type RunMember = {
  name: string;
  /** The member repo itself: rules are read from here, snapshot refs are stored here. */
  repo: string;
  /** Where the agents edit it: the repo, or the run's worktree of it. */
  tree: string;
  /** Folders linked into the tree; never part of a snapshot, diff or patch. */
  links: string[];
};

/** Snapshots every member's tree under `label` (`refs/pairloop/<runId>/<label>` in each member repo); member name to commit. */
export async function snapshotMembers(members: readonly RunMember[], runId: string, label: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const m of members) out[m.name] = await commitOf(m.tree, await snapshot(m.tree, runId, label, m.links));
  return out;
}

const refOf = (refs: Record<string, string>, m: RunMember): string => {
  const r = refs[m.name];
  if (r === undefined) throw new Error(`no snapshot for member ${JSON.stringify(m.name)}`);
  return r;
};

/**
 * What changed since `refs` (member name to snapshot), as the reviewer reads it. A member named "" gives its diff
 * as it is; a named member's diff comes under `### <name>`, with paths that start with the name, and an unchanged
 * member gives nothing. Members in order.
 */
export async function diffMembers(members: readonly RunMember[], refs: Record<string, string>): Promise<string> {
  const parts: string[] = [];
  for (const m of members) {
    if (m.name === "") {
      parts.push(await diffSince(m.tree, refOf(refs, m), m.links));
      continue;
    }
    const d = await diffSince(m.tree, refOf(refs, m), m.links, { prefix: m.name });
    if (d !== "") parts.push(`### ${m.name}\n\n${d}`);
  }
  return parts.join("\n");
}

/** Each member's binary patch from `startRefs` to its tree as it is now, relative to its own repo; empty bytes when it didn't change. */
export async function patchMembers(members: readonly RunMember[], startRefs: Record<string, string>): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  for (const m of members) out[m.name] = await patchSince(m.tree, refOf(startRefs, m), m.links);
  return out;
}

/** Puts each member's tree back to its snapshot in `refs`. */
export async function restoreMembers(members: readonly RunMember[], refs: Record<string, string>): Promise<void> {
  for (const m of members) await restore(m.tree, refOf(refs, m), m.links);
}

/**
 * The member a path from the working folder belongs to, and the rest of the path inside it. The first segment
 * must name a member; with a single member named "" the whole path is `rel`. The path is normalised first, and
 * null comes back for anything that could leave the member: a `..` segment, a leading `/`, a drive letter. A
 * named member also needs something after its name.
 */
export function splitMemberPath<M extends { name: string }>(members: readonly M[], path: string): { member: M; rel: string } | null {
  const raw = path.replace(/\\/g, "/");
  if (raw.startsWith("/") || /^[a-zA-Z]:/.test(raw)) return null;
  const p = posix.normalize(raw).replace(/\/+$/, "");
  if (p.split("/").includes("..")) return null;
  const only = members.length === 1 && members[0]!.name === "" ? members[0]! : undefined;
  if (only) return p === "" || p === "." ? null : { member: only, rel: p };
  const [first, ...rest] = p.split("/");
  const member = members.find((m) => m.name !== "" && m.name === first);
  const rel = rest.join("/");
  if (!member || rel === "" || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) return null;
  return { member, rel };
}

/**
 * What sits at the top of a workspace run's working folder besides the member trees and pairloop's own `.pairloop`
 * (where a prompt copy may go): files an agent wrote outside every repo, which no snapshot or patch carries.
 * Folders end in "/". Sorted.
 */
export async function strayEntries(root: string, members: readonly RunMember[]): Promise<string[]> {
  const names = new Set(members.map((m) => m.name));
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => !names.has(e.name) && e.name !== DIR)
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    .sort();
}

/**
 * The snapshot of `label` in each member, by name: the ref `status.snapshots` holds for a single-repo run, each
 * member's commit for a workspace run.
 */
export function labelRefs(status: Status, label: string): Record<string, string> {
  const r = status.snapshots[label];
  if (!r) throw new Error(`run ${status.id} has no ${label} snapshot`);
  if (!status.members) return { "": r };
  const out: Record<string, string> = {};
  for (const m of status.members) {
    const sha = m.snapshots[label];
    if (!sha) throw new Error(`run ${status.id} has no ${label} snapshot in ${m.name}`);
    out[m.name] = sha;
  }
  return out;
}

/** The run's members as status.json records them; a single-repo run is one member named "" working in `root`. */
export function runMembers(status: Status, project: string, root: string): RunMember[] {
  if (!status.members) return [{ name: "", repo: project, tree: root, links: status.links ?? [] }];
  return status.members.map((m) => ({ name: m.name, repo: m.repo, tree: m.worktree, links: m.links }));
}
