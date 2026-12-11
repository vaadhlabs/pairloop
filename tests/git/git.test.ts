import { describe, it, expect, afterEach } from "vitest";
import { mkdir, writeFile, readFile, rm, access, chmod, readdir, utimes, stat } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { makeRepo } from "../helpers/repo.js";
import { assertTopLevel, isRepo, isClean, snapshot, diffSince, restore, ensureExcludes, sweepTempIndexes, deleteRunRefs, hasRunRefs, uncommittedChanges, listChanges, patchSince } from "../../src/git/git.js";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups) await c();
  cleanups = [];
});
async function repo() {
  const r = await makeRepo();
  cleanups.push(r.cleanup);
  return r.root;
}
const git = (root: string, ...args: string[]) => execa("git", args, { cwd: root });
const exists = (p: string) => access(p).then(() => true, () => false);

describe("git", () => {
  it("git: isRepo tells a repo from a plain folder", async () => {
    const root = await repo();
    expect(await isRepo(root)).toBe(true);
    expect(await isRepo(join(root, "..", "pairloop-no-such-dir"))).toBe(false);
  });

  it("git: snapshot leaves index and HEAD untouched", async () => {
    const root = await repo();
    await writeFile(join(root, "new.txt"), "x");
    await writeFile(join(root, "README.md"), "changed\n");
    await git(root, "add", "README.md");
    const before = [(await git(root, "rev-parse", "HEAD")).stdout, (await git(root, "diff", "--cached")).stdout, (await git(root, "status", "--porcelain")).stdout];
    const ref = await snapshot(root, "run1", "start");
    expect(ref).toBe("refs/pairloop/run1/start");
    const after = [(await git(root, "rev-parse", "HEAD")).stdout, (await git(root, "diff", "--cached")).stdout, (await git(root, "status", "--porcelain")).stdout];
    expect(after).toEqual(before);
  });

  it("git: snapshot refs live under refs/pairloop; old refs/relay refs are neither read nor deleted", async () => {
    const root = await repo();
    const head = (await git(root, "rev-parse", "HEAD")).stdout;
    await git(root, "update-ref", "refs/relay/run1/start", head);
    expect(await hasRunRefs(root, "run1")).toBe(false);
    expect(await snapshot(root, "run1", "start")).toBe("refs/pairloop/run1/start");
    expect(await deleteRunRefs(root, "run1")).toBe(1);
    expect((await git(root, "for-each-ref", "--format=%(refname)")).stdout.split("\n").filter((r) => !r.startsWith("refs/heads/"))).toEqual(["refs/relay/run1/start"]);
  });

  it("git: snapshot includes untracked files", async () => {
    const root = await repo();
    await writeFile(join(root, "new.txt"), "hello");
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "show", `${ref}:new.txt`)).stdout).toBe("hello");
  });

  it("git: snapshot never contains .pairloop and respects .gitignore", async () => {
    const root = await repo();
    await mkdir(join(root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "a: 1\n");
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    await writeFile(join(root, "ignored.txt"), "i");
    const ref = await snapshot(root, "run1", "start");
    const files = (await git(root, "ls-tree", "-r", "--name-only", ref)).stdout.split("\n");
    expect(files).toContain(".gitignore");
    expect(files.some((f) => f.startsWith(".pairloop"))).toBe(false);
    expect(files).not.toContain("ignored.txt");
  });

  it("git: snapshot works in a repo with no commits", async () => {
    const root = await repo();
    await rm(join(root, ".git"), { recursive: true, force: true });
    await git(root, "init", "-q");
    await writeFile(join(root, "a.txt"), "a");
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "show", `${ref}:a.txt`)).stdout).toBe("a");
  });

  it("git: diffSince shows new and changed files", async () => {
    const root = await repo();
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "README.md"), "# changed\n");
    await writeFile(join(root, "added.txt"), "fresh\n");
    await mkdir(join(root, ".pairloop"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "x: 1\n");
    const diff = await diffSince(root, ref);
    expect(diff).toContain("+# changed");
    expect(diff).toContain("added.txt");
    expect(diff).toContain("+fresh");
    expect(diff).not.toContain(".pairloop");
  });

  it("git: restore brings back deleted file and removes new one", async () => {
    const root = await repo();
    await writeFile(join(root, "keep.txt"), "keep");
    const ref = await snapshot(root, "run1", "start");
    await rm(join(root, "README.md"));
    await writeFile(join(root, "keep.txt"), "mangled");
    await mkdir(join(root, "sub", "deep"), { recursive: true });
    await writeFile(join(root, "sub", "deep", "new.txt"), "n");
    await restore(root, ref);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# test\n");
    expect(await readFile(join(root, "keep.txt"), "utf8")).toBe("keep");
    expect(await exists(join(root, "sub", "deep", "new.txt"))).toBe(false);
    expect(await exists(join(root, "sub"))).toBe(false);
  });

  it("git: restore leaves ignored files and .pairloop untouched", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), "ignored.txt\n");
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "ignored.txt"), "i");
    await mkdir(join(root, ".pairloop", "runs"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "x: 1\n");
    await writeFile(join(root, ".pairloop", "runs", "r.json"), "{}");
    await restore(root, ref);
    expect(await exists(join(root, "ignored.txt"))).toBe(true);
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).toBe("x: 1\n");
    expect(await exists(join(root, ".pairloop", "runs", "r.json"))).toBe(true);
  });

  it("git: isClean false with untracked file, true when only .pairloop changed", async () => {
    const root = await repo();
    expect(await isClean(root)).toBe(true);
    await mkdir(join(root, ".pairloop", "runs"), { recursive: true });
    await writeFile(join(root, ".pairloop", "runs", "r.json"), "{}");
    await writeFile(join(root, ".pairloop", "lock"), "1");
    await writeFile(join(root, ".pairloop", "config.yaml"), "x: 1\n");
    expect(await isClean(root)).toBe(true);
    await writeFile(join(root, "stray.txt"), "s");
    expect(await isClean(root)).toBe(false);
  });

  it("git: ensureExcludes is idempotent", async () => {
    const root = await repo();
    await ensureExcludes(root);
    await ensureExcludes(root);
    const text = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    expect(text.split("\n").filter((l) => l === ".pairloop/runs/")).toHaveLength(1);
    expect(text.split("\n").filter((l) => l === ".pairloop/lock")).toHaveLength(1);
    expect(text.split("\n").filter((l) => l === ".pairloop/bench/")).toHaveLength(1);
  });

  it("git: ensureExcludes works inside a worktree", async () => {
    const root = await repo();
    const wt = join(root, "..", `wt-${Date.now()}`);
    await git(root, "worktree", "add", "-q", "-b", "side", wt);
    cleanups.push(async () => { await rm(wt, { recursive: true, force: true }); });
    await ensureExcludes(wt);
    const text = await readFile(join(root, ".git", "info", "exclude"), "utf8");
    expect(text).toContain(".pairloop/runs/");
  });

  it("git: a force-added ignored file is diffed and restored", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), "secret.txt\n");
    await writeFile(join(root, "secret.txt"), "v1");
    await git(root, "add", "-A");
    await git(root, "add", "-f", "secret.txt");
    await git(root, "commit", "-q", "-m", "track ignored");
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "secret.txt"), "v2");
    expect(await diffSince(root, ref)).toContain("+v2");
    await restore(root, ref);
    expect(await readFile(join(root, "secret.txt"), "utf8")).toBe("v1");
  });

  it("git: a subdirectory root is rejected", async () => {
    const root = await repo();
    const sub = join(root, "pkg");
    await mkdir(sub);
    await expect(assertTopLevel(sub)).rejects.toThrow(/top level/);
    await expect(snapshot(sub, "r", "s")).rejects.toThrow(/top level/);
    await expect(diffSince(sub, "refs/x")).rejects.toThrow(/top level/);
    await expect(restore(sub, "refs/x")).rejects.toThrow(/top level/);
    await expect(isClean(sub)).rejects.toThrow(/top level/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("git: snapshot reuses the index's stat cache instead of re-reading unchanged files", async () => {
    const root = await repo();
    await writeFile(join(root, "locked.txt"), "secret\n");
    // an old mtime keeps the entry clear of git's same-second "racy" re-check
    const old = new Date(Date.now() - 60_000);
    await utimes(join(root, "locked.txt"), old, old);
    await git(root, "add", "locked.txt");
    await git(root, "commit", "-q", "-m", "locked");
    // chmod moves ctime; tell git to judge by mtime and size alone, as it does where ctime is unreliable
    await git(root, "config", "core.trustctime", "false");
    await chmod(join(root, "locked.txt"), 0o000);
    try {
      await writeFile(join(root, "new.txt"), "n");
      const ref = await snapshot(root, "run1", "start");
      expect((await git(root, "show", `${ref}:new.txt`)).stdout).toBe("n");
      expect((await git(root, "show", `${ref}:locked.txt`)).stdout).toBe("secret");
      expect(await diffSince(root, ref)).toBe("");
    } finally {
      await chmod(join(root, "locked.txt"), 0o644);
    }
  });

  it("git: snapshot writes nothing to the system temp folder and leaves no temp index behind", async () => {
    const root = await repo();
    const saved = process.env.TMPDIR;
    process.env.TMPDIR = join(root, "no-such-tmp");
    try {
      await writeFile(join(root, "new.txt"), "x");
      const ref = await snapshot(root, "run1", "start");
      expect(await diffSince(root, ref)).toBe("");
    } finally {
      if (saved === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = saved;
    }
    expect((await readdir(join(root, ".git"))).filter((n) => n.startsWith("pairloop-tmp-index"))).toEqual([]);
  });

  it("git: snapshot and restore work in a linked worktree", async () => {
    const root = await repo();
    const wt = `${root}-wt`;
    cleanups.push(() => rm(wt, { recursive: true, force: true }));
    await git(root, "worktree", "add", "-q", "-b", "side2", wt);
    await writeFile(join(wt, "w.txt"), "w");
    const ref = await snapshot(wt, "run1", "start");
    await writeFile(join(wt, "w.txt"), "changed");
    await restore(wt, ref);
    expect(await readFile(join(wt, "w.txt"), "utf8")).toBe("w");
    expect(await isClean(root)).toBe(true);
  });

  it("git: restore rewrites only the files that differ", async () => {
    const root = await repo();
    await writeFile(join(root, "same.txt"), "same");
    await writeFile(join(root, "changed.txt"), "v1");
    const ref = await snapshot(root, "run1", "start");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(join(root, "same.txt"), old, old);
    await utimes(join(root, "README.md"), old, old);
    const before = [(await stat(join(root, "same.txt"))).mtimeMs, (await stat(join(root, "README.md"))).mtimeMs];
    await writeFile(join(root, "changed.txt"), "v2");
    await restore(root, ref);
    expect(await readFile(join(root, "changed.txt"), "utf8")).toBe("v1");
    expect([(await stat(join(root, "same.txt"))).mtimeMs, (await stat(join(root, "README.md"))).mtimeMs]).toEqual(before);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("git: restore reports a file it could not remove", async () => {
    const root = await repo();
    await mkdir(join(root, "locked"));
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "locked", "new.txt"), "n");
    await writeFile(join(root, "README.md"), "changed");
    await chmod(join(root, "locked"), 0o555);
    try {
      await expect(restore(root, ref)).rejects.toThrow(/could not remove locked\/new\.txt/);
      expect(await readFile(join(root, "README.md"), "utf8")).toBe("# test\n");
    } finally {
      await chmod(join(root, "locked"), 0o755);
    }
  });

  it("git: a snapshot commit is authored and titled by pairloop", async () => {
    const root = await repo();
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "log", "-1", "--format=%an <%ae>|%cn|%s", ref)).stdout).toBe("pairloop <pairloop@localhost>|pairloop|pairloop snapshot start");
  });
  async function flagged(root: string, flag: "--assume-unchanged" | "--skip-worktree") {
    await writeFile(join(root, "hidden.txt"), "v1");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "add hidden");
    await git(root, "update-index", flag, "hidden.txt");
    await writeFile(join(root, "hidden.txt"), "v2");
  }

  it("git: snapshot sees edits to an assume-unchanged file", async () => {
    const root = await repo();
    await flagged(root, "--assume-unchanged");
    const before = (await git(root, "ls-files", "-v")).stdout;
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "show", `${ref}:hidden.txt`)).stdout).toBe("v2");
    await writeFile(join(root, "hidden.txt"), "v3");
    expect(await diffSince(root, ref)).toContain("+v3");
    expect((await git(root, "ls-files", "-v")).stdout).toBe(before);
  });

  it("git: snapshot sees edits to a skip-worktree file", async () => {
    const root = await repo();
    await flagged(root, "--skip-worktree");
    const before = (await git(root, "ls-files", "-v")).stdout;
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "show", `${ref}:hidden.txt`)).stdout).toBe("v2");
    expect((await git(root, "ls-files", "-v")).stdout).toBe(before);
    expect(before).toContain("S hidden.txt");
  });

  it("git: a skip-worktree file missing from disk is not read as a deletion", async () => {
    const root = await repo();
    await flagged(root, "--skip-worktree");
    await rm(join(root, "hidden.txt"));
    const ref = await snapshot(root, "run1", "start");
    expect((await git(root, "show", `${ref}:hidden.txt`)).stdout).toBe("v1");
  });

  it("git: restore brings back an assume-unchanged file", async () => {
    const root = await repo();
    await flagged(root, "--assume-unchanged");
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "hidden.txt"), "v3");
    await restore(root, ref);
    expect(await readFile(join(root, "hidden.txt"), "utf8")).toBe("v2");
    expect((await git(root, "ls-files", "-v")).stdout).toContain("h hidden.txt");
  });
  it("git: stale temp indexes older than 1 hour are removed at run start", async () => {
    const root = await repo();
    const dir = join(root, ".git");
    const old = join(dir, "pairloop-tmp-index-aaaaaa");
    const oldLock = join(dir, "pairloop-tmp-index-bbbbbb.lock");
    const fresh = join(dir, "pairloop-tmp-index-cccccc");
    const other = join(dir, "other-file");
    for (const f of [old, oldLock, fresh, other]) await writeFile(f, "x");
    const longAgo = new Date(Date.now() - 2 * 3600_000);
    for (const f of [old, oldLock, other]) await utimes(f, longAgo, longAgo);
    await sweepTempIndexes(root);
    expect(await exists(old)).toBe(false);
    expect(await exists(oldLock)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(other)).toBe(true);
  });

  it("git: isClean is false when a submodule has uncommitted changes", async () => {
    const root = await repo();
    const lib = await repo();
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await git(root, "commit", "-q", "-m", "add lib");
    expect(await isClean(root)).toBe(true);
    await writeFile(join(root, "lib", "README.md"), "# changed inside the submodule\n");
    expect(await isClean(root)).toBe(false);
  });

  it("git: untracked content inside a submodule does not make isClean false", async () => {
    const root = await repo();
    const lib = await repo();
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await git(root, "commit", "-q", "-m", "add lib");
    await writeFile(join(root, "lib", "scratch.txt"), "untracked inside the submodule\n");
    expect(await isClean(root)).toBe(true);
  });

  it("git: a modified tracked file inside a submodule still does", async () => {
    const root = await repo();
    const lib = await repo();
    await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
    await git(root, "commit", "-q", "-m", "add lib");
    await writeFile(join(root, "lib", "README.md"), "# modified\n");
    expect(await isClean(root)).toBe(false);
  });

  it("git: isClean agrees with snapshots about assume-unchanged edits", async () => {
    const root = await repo();
    await flagged(root, "--assume-unchanged");
    expect(await isClean(root)).toBe(false);
  });

  it("git: isClean agrees with snapshots about skip-worktree edits", async () => {
    const root = await repo();
    await flagged(root, "--skip-worktree");
    expect(await isClean(root)).toBe(false);
  });

  it("git: isClean in a repo with no commits is true when empty and false with files", async () => {
    const root = await repo();
    await rm(join(root, ".git"), { recursive: true, force: true });
    await rm(join(root, "README.md"));
    await git(root, "init", "-q");
    expect(await isClean(root)).toBe(true);
    await writeFile(join(root, "a.txt"), "a");
    expect(await isClean(root)).toBe(false);
  });

  it("git: a freshly created temp index with an old mtime survives the sweep, an old-named one does not", async () => {
    const root = await repo();
    const dir = join(root, ".git");
    const live = join(dir, `pairloop-tmp-index-${Date.now()}-aaaaaa`);
    const dead = join(dir, `pairloop-tmp-index-${Date.now() - 2 * 3600_000}-bbbbbb`);
    for (const f of [live, dead]) {
      await writeFile(f, "x");
      await utimes(f, new Date(0), new Date(0));
    }
    await sweepTempIndexes(root);
    expect(await exists(live)).toBe(true);
    expect(await exists(dead)).toBe(false);
  });


  // ---- .pairloop/ in .gitignore, as init writes it ------------------------------------------------

  const treeFiles = async (root: string, ref: string) => (await git(root, "ls-tree", "-r", "--name-only", ref)).stdout.split("\n").filter(Boolean);
  async function commitIgnore(root: string, text: string) {
    await writeFile(join(root, ".gitignore"), text);
    await git(root, "add", ".gitignore");
    await git(root, "commit", "-q", "-m", "ignore");
  }

  for (const ignored of [true, false]) {
    it(`git: with .pairloop ${ignored ? "" : "not "}ignored, snapshot, diff, restore and the clean check work and .pairloop never enters a snapshot`, async () => {
      const root = await repo();
      if (ignored) await commitIgnore(root, "dist/\n.pairloop/\n");
      await mkdir(join(root, ".pairloop", "runs", "r1"), { recursive: true });
      await writeFile(join(root, ".pairloop", "runs", "r1", "status.json"), "{}");
      await writeFile(join(root, ".pairloop", "config.yaml"), "version: 1\n");
      expect(await isClean(root)).toBe(true);
      const start = await snapshot(root, "run1", "start");
      await writeFile(join(root, "a.txt"), "new\n");
      const after = await snapshot(root, "run1", "after");
      for (const ref of [start, after]) expect((await treeFiles(root, ref)).filter((f) => f.startsWith(".pairloop"))).toEqual([]);
      expect(await diffSince(root, start)).toContain("a.txt");
      expect(await diffSince(root, start)).not.toContain(".pairloop");
      expect(Buffer.from(await patchSince(root, start)).toString()).toContain("a.txt");
      expect(await isClean(root)).toBe(false);
      await restore(root, start);
      expect(await exists(join(root, "a.txt"))).toBe(false);
      expect(await exists(join(root, ".pairloop", "runs", "r1", "status.json"))).toBe(true);
      expect(await isClean(root)).toBe(true);
    });
  }

  it("git: a linked folder that .gitignore ignores doesn't break a snapshot and never enters it", async () => {
    const root = await repo();
    await commitIgnore(root, "node_modules\n");
    const target = join(root, "..", `pairloop-link-target-${Date.now()}`);
    await mkdir(target, { recursive: true });
    cleanups.push(() => rm(target, { recursive: true, force: true }));
    await writeFile(join(target, "x.js"), "x");
    await execa("ln", ["-s", target, join(root, "node_modules")]);
    const ref = await snapshot(root, "run1", "start", ["node_modules"]);
    expect(await treeFiles(root, ref)).not.toContain("node_modules");
    expect(await isClean(root, ["node_modules"])).toBe(true);
    expect(await diffSince(root, ref, ["node_modules"])).toBe("");
  });

  it("git: committed .pairloop config and rules are not uncommitted changes, edited or not, and a snapshot round trip keeps them", async () => {
    const root = await repo();
    await mkdir(join(root, ".pairloop", "rules"), { recursive: true });
    await writeFile(join(root, ".pairloop", "config.yaml"), "version: 1\n");
    await writeFile(join(root, ".pairloop", "rules", "shared.md"), "be kind\n");
    await git(root, "add", ".pairloop");
    await git(root, "commit", "-q", "-m", "pairloop setup");
    expect(await uncommittedChanges(root)).toEqual([]);
    await writeFile(join(root, ".pairloop", "rules", "shared.md"), "be kinder\n");
    expect(await uncommittedChanges(root)).toEqual([]);
    await writeFile(join(root, "README.md"), "changed\n");
    expect(await uncommittedChanges(root)).toEqual(["README.md"]);
    const ref = await snapshot(root, "run1", "start");
    await writeFile(join(root, "README.md"), "changed again\n");
    await restore(root, ref);
    expect(await readFile(join(root, ".pairloop", "rules", "shared.md"), "utf8")).toBe("be kinder\n");
    expect(await readFile(join(root, ".pairloop", "config.yaml"), "utf8")).toBe("version: 1\n");
  });

  // ---- the clean check forgives pairloop's own .gitignore line -------------------------------------

  it("git: a .gitignore whose only change is init's .pairloop/ line is clean", async () => {
    const root = await repo();
    await commitIgnore(root, "dist/");
    for (const line of [".pairloop/", ".pairloop", "/.pairloop", "/.pairloop/"]) {
      await writeFile(join(root, ".gitignore"), `dist/\n\n${line}\n`);
      expect(await uncommittedChanges(root), line).toEqual([]);
      expect(await isClean(root)).toBe(true);
    }
    // staged as well as on disk
    await git(root, "add", ".gitignore");
    expect(await isClean(root)).toBe(true);
  });

  it("git: any other change to .gitignore, or to another file, is dirty and named", async () => {
    const root = await repo();
    await commitIgnore(root, "dist/\nbuild/\n");
    await writeFile(join(root, ".gitignore"), "dist/\nbuild/\n.pairloop/\ncoverage/\n");
    expect(await uncommittedChanges(root)).toEqual([".gitignore"]);
    // a removed line is a change too, even with the .pairloop line added
    await writeFile(join(root, ".gitignore"), "dist/\n.pairloop/\n");
    expect(await uncommittedChanges(root)).toEqual([".gitignore"]);
    await writeFile(join(root, ".gitignore"), "dist/\nbuild/\n.pairloop/\n");
    await writeFile(join(root, "README.md"), "changed\n");
    await writeFile(join(root, "new.txt"), "x");
    expect(await uncommittedChanges(root)).toEqual(["README.md", "new.txt"]);
    expect(await isClean(root)).toBe(false);
  });

  it("git: a new, untracked .gitignore holding only the .pairloop line is clean; with anything else it is not", async () => {
    const root = await repo();
    await writeFile(join(root, ".gitignore"), ".pairloop/\n");
    expect(await isClean(root)).toBe(true);
    await writeFile(join(root, ".gitignore"), ".pairloop/\nnode_modules/\n");
    expect(await uncommittedChanges(root)).toEqual([".gitignore"]);
  });

  it("git: listChanges names up to five files, then how many more", () => {
    expect(listChanges(["a"])).toBe("a");
    expect(listChanges(["a", "b"])).toBe("a, b");
    expect(listChanges(["a", "b", "c", "d", "e"])).toBe("a, b, c, d, e");
    expect(listChanges(["a", "b", "c", "d", "e", "f", "g"])).toBe("a, b, c, d, e and 2 more");
  });
});

