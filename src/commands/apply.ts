import { lstat, readFile, rm, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";
import { execa } from "execa";
import { DIR, NAME } from "../constants.js";
import { headCommit, patchSince } from "../git/git.js";
import { acquireLock, acquireLockIn, LockError, readStatus, runDir, runDirIn, RUN_ID, writeStatus, type MemberStatus, type Status } from "../run/store.js";
import { workspaceTrees } from "../run/workspace-run.js";
import { shellPath, workspaceArg } from "../util/shell.js";
import type { Workspace } from "../workspace/file.js";
import { removeRunTree, runTreeAlive } from "../worktree/tree.js";
import { writeAtomic } from "../util/fs.js";
import { guard } from "./common.js";

/** What apply or discard did: the exit code and the lines the CLI prints. `streams` says, line by line, where the CLI prints it. */
export type Settled = { code: number; lines: string[]; streams: ("out" | "err")[]; missing: boolean };
export type OnLine = (line: string, stream: "out" | "err") => void;

/** Collects the lines a settle prints, so the CLI and the settings page show the same words. */
export class Out {
  private lines: string[] = [];
  private streams: ("out" | "err")[] = [];
  private missing = false;
  /** `onLine` sees each line as it happens, so the CLI prints even if a later step throws. */
  constructor(private onLine?: OnLine) {}
  log(m: string): void {
    this.lines.push(m);
    this.streams.push("out");
    this.onLine?.(m, "out");
  }
  warn(m: string): void {
    this.lines.push(m);
    this.streams.push("err");
    this.onLine?.(m, "err");
  }
  fail(message: string): 1 {
    this.warn(message);
    return 1;
  }
  /** The run doesn't exist: a refusal the page reports as 404. */
  none(runId: string): 1 {
    this.missing = true;
    return this.fail(`no run named ${runId}`);
  }
  failed(runId: string, why: string): 1 {
    this.warn(`the patch doesn't apply cleanly to your working tree; nothing was changed.\n${why}`);
    this.warn(`to merge it with your changes, run: ${THREE_WAY(runId)}`);
    return 1;
  }
  /** A member's patch doesn't apply: which member, why, and the command that merges it by hand. */
  memberFailed(name: string, why: string, command: string): void {
    this.warn(`member ${name}: the patch doesn't apply cleanly to its working tree.\n${why}`);
    this.warn(`to merge it with your changes, run: ${command}`);
  }
  settled(code: number): Settled {
    return { code, lines: this.lines, streams: this.streams, missing: this.missing };
  }
}

/** The CLI's printing of a line. */
export const printLine: OnLine = (line, stream) => (stream === "err" ? console.error(line) : console.log(line));

/** Reads a run's status, or null when the run doesn't exist. */
export async function statusOrNull(dir: string): Promise<Status | null> {
  try {
    return await readStatus(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** The refusal shared by apply and discard, or null when the run is a worktree run still to be settled. */
export function notSettleable(status: Status, verb: string): string | null {
  if (status.worktree === undefined) return `run ${status.id} ran in your own working tree; there is no worktree to ${verb}`;
  if (status.state === "applied" || status.state === "discarded") return `run ${status.id} was already ${status.state}`;
  return null;
}

const THREE_WAY = (id: string) => `git apply --3way ${DIR}/runs/${id}/result.patch`;

// The user's apply.whitespace must neither refuse nor rewrite a patch pairloop built.
const WS = "--whitespace=nowarn";

async function gitApply(root: string, args: string[], file: string): Promise<{ ok: boolean; out: string }> {
  const r = await execa("git", ["apply", WS, ...args, file], { cwd: root, reject: false, all: true });
  return { ok: r.exitCode === 0, out: (r.all ?? "").toString().trim() || `git apply failed on ${file}` };
}

/** Files named by `git apply --numstat -z`: `added\tdeleted\tpath\0` per file. */
function filesOf(numstat: string): string[] {
  return numstat.split("\0").filter(Boolean).map((rec) => rec.split("\t").slice(2).join("\t"));
}

const outside = (target: string) => isAbsolute(target) || /^[a-z]:/i.test(target) || target.startsWith("\\") || target.startsWith("/");

/** Git's C-style quoting of a path in a patch header: `"sub/\303\251"` is `sub/é`. Unquoted paths pass through. */
export function unquote(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"'))) return raw;
  const bytes: number[] = [];
  const simple: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, "\\": 92 };
  const body = raw.slice(1, -1);
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c));
      continue;
    }
    const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1))?.[0];
    if (oct) {
      bytes.push(parseInt(oct, 8) & 0xff);
      i += oct.length;
    } else if (body[i + 1] !== undefined && simple[body[i + 1] as string] !== undefined) {
      bytes.push(simple[body[i + 1] as string] as number);
      i++;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The path on a `+++ ` header line without its `b/` prefix (and the tab git adds after a name with a space). */
function newPath(block: string): string | null {
  const m = /^\+\+\+ (.*)$/m.exec(block);
  if (!m) return null;
  const path = unquote((m[1] as string).replace(/\t.*$/, ""));
  return path.startsWith("b/") ? path.slice(2) : path;
}

/** Symlinks the patch creates or changes whose target is absolute or leaves the project: `path -> target`. */
function badLinks(patch: string): string[] {
  const bad: string[] = [];
  for (const block of patch.split(/^diff --git /m).slice(1)) {
    if (/^deleted file mode/m.test(block)) continue;
    if (!/^(new file mode|new mode) 120000$/m.test(block) && !/^index \S+ 120000$/m.test(block)) continue;
    const path = newPath(block);
    if (path === null) {
      bad.push(`${block.split("\n", 1)[0]} (path not readable)`);
      continue;
    }
    const target = /^\+(?!\+\+ )(.*)$/m.exec(block)?.[1] ?? "";
    const resolved = normalize(join(dirname(path), target));
    if (outside(target) || resolved === ".." || resolved.startsWith(`..${sep}`)) bad.push(`${path} -> ${target}`);
  }
  return bad;
}

/** Why a patch must not be applied, or null. Looks at every path and every symlink it creates. */
function unsafe(files: string[], patch: string): string | null {
  // pairloop's patches are made with --no-renames, and numstat names only a rename's destination
  if (/^(rename|copy) (from|to) /m.test(patch)) return "this patch was edited (it has a rename or copy header); apply it by hand";
  const own = files.filter((f) => f.split("/").some((seg) => [DIR, ".git"].includes(seg.toLowerCase())));
  if (own.length) return `the patch touches ${own.join(", ")}; ${DIR}/ and .git are never written by apply`;
  const links = badLinks(patch);
  if (links.length) return `the patch adds a symlink that points outside the project: ${links.join(", ")}`;
  return null;
}

/** What vetting one patch against one repo found. */
type Vetted =
  | { kind: "refused"; message: string }
  | { kind: "conflict"; why: string }
  /** the patch is in the working tree already (a crash after the apply) */
  | { kind: "present"; files: string[] }
  | { kind: "ready"; files: string[] };

/**
 * Every check apply makes before it writes: git can read the patch, nothing in it touches `.pairloop`/`.git` or a
 * symlink out of the repo, no rename or copy header, and `git apply --check` passes (or the reverse does: the patch
 * is already there). The one place the single-repo and the per-member apply share. Writes nothing. `label` names the
 * patch file in a refusal; `who` prefixes the HEAD warning for a member.
 */
async function vetPatch(repo: string, file: string, patch: Buffer, baseRef: string | undefined, label: string, who: string, out: Out): Promise<Vetted> {
  const num = await execa("git", ["apply", WS, "--numstat", "-z", file], { cwd: repo, reject: false });
  if (num.exitCode !== 0) return { kind: "refused", message: `git can't read ${label}: ${String(num.stderr).trim()}` };
  const files = filesOf(String(num.stdout));
  const bad = unsafe(files, patch.toString("utf8"));
  if (bad) return { kind: "refused", message: `${bad}; nothing was changed` };
  const head = await headCommit(repo);
  if (baseRef && head !== baseRef) {
    out.warn(`warning: ${who}HEAD moved since this run started (${baseRef.slice(0, 8)} -> ${(head ?? "none").slice(0, 8)}); applying anyway`);
  }
  const check = await gitApply(repo, ["--check", "--binary"], file);
  if (check.ok) return { kind: "ready", files };
  if ((await gitApply(repo, ["--check", "--binary", "--reverse"], file)).ok) return { kind: "present", files };
  return { kind: "conflict", why: check.out };
}

/** Where a workspace run is: apply, discard and restore find its run folder and locks through the workspace's state folder. */
export type WorkspaceOpts = { workspace?: Workspace };

/** The refusal when a run and the `--workspace` the caller gave don't belong together, or null. */
export function workspaceMismatch(status: Status, ws: Workspace | undefined): string | null {
  if (ws) {
    if (!status.members || status.workspace !== ws.file) return `run ${status.id} is not a run of ${ws.file}`;
    return null;
  }
  if (status.members) return `run ${status.id} is a workspace run; add${status.workspace ? workspaceArg(status.workspace) : " --workspace <file>"}`;
  return null;
}

/** The run folder: in the project, or in the workspace's state folder. */
export const runDirOf = (root: string, runId: string, ws?: Workspace) => (ws ? runDirIn(ws.stateDir, runId) : runDir(root, runId));

/**
 * Puts a finished worktree run's changes into the project's working tree (never the index), then removes the
 * worktree and marks the run applied. While the worktree exists it is the source of truth: result.patch is
 * rebuilt from it the way the end of a run builds it, so a restore or a hand edit there after the run ended is
 * what lands. The saved patch is used only when the worktree is gone. If the patch doesn't apply, nothing is
 * written and the exact `git apply --3way` command is printed. Refused while the run holds its lock, and while
 * anything holds the project-tree lock (`.pairloop/lock`): a run in the project's own tree, or another apply. A patch
 * already in the tree (a crash after the apply) is recognised and the run is finished instead of failing.
 *
 * A workspace run (`opts.workspace`) does the same per member repo; see applyMembers. `opts.only` names one member.
 */
export async function applyRun(root: string, runId: string, onLine?: OnLine, opts: WorkspaceOpts & { only?: string } = {}): Promise<Settled> {
  const out = new Out(onLine);
  const code = await (async (): Promise<number> => {
    if (!RUN_ID.test(runId)) return out.none(runId);
    const dir = runDirOf(root, runId, opts.workspace);
    const first = await statusOrNull(dir);
    if (!first) return out.none(runId);
    const mismatch = workspaceMismatch(first, opts.workspace);
    if (mismatch) return out.fail(mismatch);
    if (first.members) return applyMembers(runId, dir, opts.workspace as Workspace, opts.only, out);
    if (opts.only !== undefined) return out.fail("--only names a workspace member; this run is in one repository");
    const refusal = notSettleable(first, "apply");
    if (refusal && !(first.state === "applied" && first.worktree !== undefined && (await runTreeAlive(first.worktree)))) return out.fail(refusal);
    // Held while we work: refuses a running run, and a resume can't start halfway through the apply.
    const release = await acquireLock(root, runId, { worktree: true, max: Number.POSITIVE_INFINITY });
    let releaseTree: (() => Promise<void>) | undefined;
    try {
      // apply writes the project's tree: never under a run working there, and one apply at a time
      releaseTree = await acquireLock(root, runId);
      const status = await statusOrNull(dir);
      if (!status) return out.none(runId);
      if (status.worktree === undefined) return out.fail(notSettleable(status, "apply") as string);
      if (status.state === "applied") {
        // an earlier apply landed the patch and was cut short before the worktree went
        if (await removeTree(root, status, dir, out)) out.log(`run ${runId} was already applied; worktree removed`);
        return 0;
      }
      const again = notSettleable(status, "apply");
      if (again) return out.fail(again);
      const file = join(dir, "result.patch");
      const rebuilt = await rebuildPatch(status, dir);
      if (rebuilt === "none") {
        const start = status.snapshots.start;
        return out.fail(`run ${runId} has no result.patch and ${!start ? "no start snapshot" : "its worktree is gone"}; ${NAME} discard ${runId} clears it`);
      }
      if (rebuilt === "changed") out.log("the worktree changed since result.patch was written; applying it as it is now");
      const patch = await readFile(file);
      if (patch.toString().trim() === "") {
        const gone = await finish(root, dir, status, out);
        out.log(`nothing to apply; the run changed no files${gone ? ". worktree removed" : ""}`);
        return 0;
      }
      const vetted = await vetPatch(root, file, patch, status.base_ref, `${DIR}/runs/${runId}/result.patch`, "", out);
      if (vetted.kind === "refused") return out.fail(vetted.message);
      if (vetted.kind === "conflict") return out.failed(runId, vetted.why);
      if (vetted.kind === "present") {
        const gone = await finish(root, dir, status, out);
        out.log(`run ${runId}: the patch is already in your working tree; run marked applied${gone ? "; worktree removed" : ""}`);
        return 0;
      }
      const applied = await gitApply(root, ["--binary"], file);
      if (!applied.ok) return out.failed(runId, applied.out);
      const removed = await finish(root, dir, status, out);
      out.log(`applied run ${runId}: ${vetted.files.length} file${vetted.files.length === 1 ? "" : "s"} changed`);
      for (const f of vetted.files) out.log(`  ${f}`);
      if (removed) out.log("worktree removed");
      return 0;
    } finally {
      await releaseTree?.();
      await release();
    }
  })();
  return out.settled(code);
}

/** `pairloop apply <id> --workspace <file>`, as the hint to finish or retry. */
const again = (id: string, ws: Workspace) => `${NAME} apply ${id}${workspaceArg(ws.file)}`;

/**
 * apply for a workspace run. Takes the run's lock and the `.pairloop/lock` of every member it will write (refusing,
 * with the member named, while any is held), rebuilds each member's patch from its live worktree, and vets every
 * one (safety scan, `git apply --check`) before writing anything: one member that fails writes nothing anywhere.
 * Then it applies member by member. Each applied member is recorded in `status.applied` before its worktree goes,
 * so if a later member fails (something changed between check and apply) the run stays `accepted`, says which
 * members are in and which aren't, and a second apply does the rest. `only` applies just that member.
 */
async function applyMembers(runId: string, dir: string, ws: Workspace, only: string | undefined, out: Out): Promise<number> {
  const first = (await statusOrNull(dir)) as Status;
  const all = first.members as MemberStatus[];
  if (only !== undefined && !all.some((m) => m.name === only)) return out.fail(`run ${runId} has no member named ${only}; members: ${all.map((m) => m.name).join(", ")}`);
  if (first.state === "discarded") return out.fail(`run ${runId} was already discarded`);
  const release = await acquireLockIn(ws.stateDir, runId, { worktree: true, max: Number.POSITIVE_INFINITY });
  const held: Array<() => Promise<void>> = [];
  try {
    const status = await statusOrNull(dir);
    if (!status || !status.members) return out.none(runId);
    if (status.state === "discarded") return out.fail(`run ${runId} was already discarded`);
    const members = status.members;
    const done = new Set(status.applied ?? []);
    const inOrder = () => members.map((m) => m.name).filter((n) => done.has(n));
    const stuck = new Map<string, string>();
    const trees = workspaceTrees(ws, members.map((m) => m.repo));
    /** Removes one applied member's worktree if it is still there; false (and a note kept) when it can't go. */
    const drop = async (m: MemberStatus): Promise<boolean> => {
      try {
        await removeRunTree(m.repo, runId, { at: m.worktree, workspace: trees });
        stuck.delete(m.name);
        return true;
      } catch (e) {
        stuck.set(m.name, e instanceof Error ? e.message : String(e));
        out.warn(`warning: the worktree of ${m.name} could not be removed (${stuck.get(m.name)}); delete ${m.worktree} by hand`);
        return false;
      }
    };
    /** Worktrees of members already applied that are still there (an earlier apply was cut short or couldn't remove them). */
    const leftovers = async () => {
      const left: MemberStatus[] = [];
      for (const m of members) if (done.has(m.name) && (await runTreeAlive(m.worktree))) left.push(m);
      return left;
    };
    /** The run's reason and, when nothing is left, its empty folder of worktrees: written last, from what is true now. */
    const settle = async () => {
      const left = await leftovers();
      if (status.state === "applied" && left.length) {
        status.reason = `applied; the worktree of ${left.map((m) => m.name).join(", ")} could not be removed (${[...stuck.values()][0] ?? "still there"}); delete ${left.map((m) => m.worktree).join(", ")} by hand`;
      } else if (status.state === "applied") {
        delete status.reason;
        if (status.worktree !== undefined) await rmdir(status.worktree).catch(() => {});
      } else if (done.size > 0) {
        const rest = members.filter((m) => !done.has(m.name)).map((m) => m.name);
        status.reason = `part applied: ${inOrder().join(", ")} in, ${rest.join(", ")} not`;
      }
      status.applied = inOrder();
      status.updated_at = new Date().toISOString();
      await writeStatus(dir, status);
      return left.length;
    };

    // a member marked applied whose worktree survived (removal failed, or the process died after the mark) goes now
    let swept = 0;
    for (const m of await leftovers()) if (await drop(m)) swept++;
    if (swept) out.log(`removed ${swept} worktree${swept === 1 ? "" : "s"} left behind by an earlier apply`);
    const pending = members.filter((m) => (only === undefined || m.name === only) && !done.has(m.name));
    if (pending.length === 0) {
      const left = await settle();
      if (status.state === "applied" && swept === 0 && left === 0) return out.fail(`run ${runId} was already applied`);
      out.log(only !== undefined ? `member ${only} of run ${runId} is already applied` : `every member of run ${runId} is already applied`);
      return 0;
    }
    for (const m of pending) {
      try {
        held.push(await lockMember(m.repo, runId));
      } catch (e) {
        if (e instanceof LockError) return out.fail(`member ${m.name} is in use: run ${e.runId} holds ${DIR}/lock in ${m.repo}; nothing was changed in any member`);
        throw e;
      }
    }

    // 1. every member's patch from its live worktree, vetted; nothing is written to a repo yet
    type Plan = { m: MemberStatus; file: string; vetted: Extract<Vetted, { files: string[] }> | "empty" };
    const plans: Plan[] = [];
    let failed = false;
    for (const m of pending) {
      const file = join(dir, `result-${m.name}.patch`);
      try {
        const rebuilt = await rebuildPatchFile(file, m.worktree, m.snapshots.start, m.links, true);
        if (rebuilt === "none") {
          out.warn(`member ${m.name}: no patch was saved and its worktree is gone; ${NAME} discard ${runId}${workspaceArg(ws.file)} clears the run`);
          failed = true;
          continue;
        }
        if (rebuilt === "changed" || rebuilt === "emptied") out.log(`the worktree of ${m.name} changed since its patch was written; applying it as it is now`);
        if (rebuilt === "empty" || rebuilt === "emptied") {
          plans.push({ m, file, vetted: "empty" });
          continue;
        }
        const patch = await readFile(file);
        const vetted = await vetPatch(m.repo, file, patch, m.base_ref, `${file}`, `${m.name}: `, out);
        if (vetted.kind === "refused") {
          out.warn(`member ${m.name}: ${vetted.message}`);
          failed = true;
        } else if (vetted.kind === "conflict") {
          out.memberFailed(m.name, vetted.why, `git -C ${shellPath(m.repo)} apply --3way ${shellPath(file)}`);
          failed = true;
        } else plans.push({ m, file, vetted });
      } catch (e) {
        out.warn(`member ${m.name}: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`);
        failed = true;
      }
    }
    if (failed) {
      out.warn("nothing was changed in any member");
      return 1;
    }

    // 2. member by member; the run keeps a record of who is in
    const changed: string[] = [];
    let total = 0;
    for (const p of plans) {
      if (p.vetted !== "empty") {
        const r = p.vetted.kind === "ready" ? await gitApply(p.m.repo, ["--binary"], p.file) : { ok: true, out: "" };
        if (!r.ok) {
          status.state = "accepted";
          await settle();
          const rest = members.filter((m) => !done.has(m.name));
          out.memberFailed(p.m.name, r.out, `git -C ${shellPath(p.m.repo)} apply --3way ${shellPath(p.file)}`);
          out.warn(`stopped: applied ${inOrder().join(", ") || "none"}; not applied ${rest.map((m) => m.name).join(", ")}; ${again(runId, ws)} does the rest`);
          return 1;
        }
        if (p.vetted.kind === "present") out.log(`member ${p.m.name}: the patch is already in its working tree`);
        else {
          total += p.vetted.files.length;
          changed.push(...p.vetted.files.map((f) => `${p.m.name}/${f}`));
        }
      }
      done.add(p.m.name);
      status.applied = inOrder();
      if (members.every((m) => done.has(m.name))) {
        status.state = "applied";
        status.reason = "applied; worktree removal pending";
      }
      status.updated_at = new Date().toISOString();
      await writeStatus(dir, status);
      await drop(p.m);
    }
    const left = await settle();
    if (changed.length === 0) out.log(`nothing to apply${only !== undefined ? ` in ${only}` : ""}; ${only !== undefined ? "it" : "the run"} changed no files`);
    else {
      const names = new Set(changed.map((c) => c.split("/")[0]));
      out.log(`applied run ${runId}: ${total} file${total === 1 ? "" : "s"} changed in ${names.size} member${names.size === 1 ? "" : "s"}`);
      for (const f of changed) out.log(`  ${f}`);
    }
    const rest = members.filter((m) => !done.has(m.name)).map((m) => m.name);
    if (rest.length) out.log(`not applied yet: ${rest.join(", ")}; ${again(runId, ws)} does the rest`);
    else if (left === 0) out.log("worktrees removed");
    return 0;
  } finally {
    for (const h of held.reverse()) await h();
    await release();
  }
}

/**
 * The member's `.pairloop/lock`. The folder is made only when the repo has none, and only a folder this call made is
 * removed again; one the user already had is never touched.
 */
async function lockMember(repo: string, runId: string): Promise<() => Promise<void>> {
  const folder = join(repo, DIR);
  const made = !(await lstat(folder).then(() => true, () => false));
  const cleanup = async () => {
    if (made) await rmdir(folder).catch(() => {});
  };
  let release: () => Promise<void>;
  try {
    release = await acquireLock(repo, runId);
  } catch (e) {
    await cleanup();
    throw e;
  }
  return async () => {
    await release();
    await cleanup();
  };
}

/**
 * Rewrites a patch file from the tree it describes (start snapshot to the tree as it is, links left out). "same"
 * when it already matched, "changed" or "written" when it was rewritten, "kept" when the tree is gone and the saved
 * patch is all there is, "none" when there is neither. `dropEmpty` (a workspace member) removes the file when
 * nothing changed instead of writing an empty one: "empty", or "emptied" when a saved patch said otherwise.
 */
async function rebuildPatchFile(
  file: string,
  tree: string | undefined,
  start: string | undefined,
  links: readonly string[],
  dropEmpty: boolean,
): Promise<"same" | "changed" | "written" | "empty" | "emptied" | "kept" | "none"> {
  const saved = await readFile(file).catch(() => null);
  if (!start || tree === undefined || !(await runTreeAlive(tree))) return saved ? "kept" : "none";
  const now = await patchSince(tree, start, links);
  if (dropEmpty && now.length === 0) {
    await rm(file, { force: true });
    return saved ? "emptied" : "empty";
  }
  if (saved && Buffer.compare(saved, Buffer.from(now)) === 0) return "same";
  await writeAtomic(file, now);
  return saved ? "changed" : "written";
}

/** A workspace member's patch file rebuilt from its worktree; see rebuildPatchFile. */
export async function rebuildMemberPatch(m: MemberStatus, file: string) {
  return rebuildPatchFile(file, m.worktree, m.snapshots.start, m.links, true);
}

/**
 * While the run's worktree exists, rewrites result.patch from it with the function the end of a run uses (start
 * snapshot to the worktree as it is, links left out). "changed" when that differs from the patch on disk,
 * "kept" when the worktree is gone and the saved patch is all there is, "none" when there is neither.
 */
export async function rebuildPatch(status: Status, dir: string): Promise<"same" | "changed" | "written" | "kept" | "none"> {
  const r = await rebuildPatchFile(join(dir, "result.patch"), status.worktree, status.snapshots.start, status.links ?? [], false);
  return r as "same" | "changed" | "written" | "kept" | "none";
}

/** The CLI command: prints what applyRun says. */
export async function applyCommand(root: string, runId: string, opts: WorkspaceOpts & { only?: string } = {}): Promise<number> {
  return guard(async () => (await applyRun(root, runId, printLine, opts)).code);
}

/** Marks the run applied first, so a crash from here on leaves a run that says what happened; then removes the worktree. */
async function finish(root: string, dir: string, status: Status, out: Out): Promise<boolean> {
  status.state = "applied";
  status.reason = "applied; worktree removal pending";
  status.updated_at = new Date().toISOString();
  await writeStatus(dir, status);
  return removeTree(root, status, dir, out);
}

/** A removal that fails is a warning: the patch is in, the run is applied. */
async function removeTree(root: string, status: Status, dir: string, out: Out): Promise<boolean> {
  try {
    await removeRunTree(root, status.id);
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    status.reason = `applied; the worktree could not be removed (${why}); delete ${status.worktree} by hand`;
    await writeStatus(dir, status);
    out.warn(`warning: ${status.reason}`);
    return false;
  }
  delete status.reason;
  status.updated_at = new Date().toISOString();
  await writeStatus(dir, status);
  return true;
}
