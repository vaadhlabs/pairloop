import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cloneRootName } from "../../src/git/git.js";
import { revealHidden, withTaskTree } from "../../src/bench/worktree.js";
import type { BenchTask } from "../../src/bench/tasks.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let wt: string;
const plain: BenchTask = { name: "t1", dir: "", prompt: "p", check: "true", timeout_s: 30 };
const list = async () => (await execa("git", ["worktree", "list", "--porcelain"], { cwd: repo.root })).stdout;
beforeEach(async () => {
  repo = await makeRepo();
  wt = join(repo.root, ".pairloop", "bench", "b1", "wt-1");
  await mkdir(join(repo.root, ".pairloop", "rules"), { recursive: true });
  await writeFile(join(repo.root, ".pairloop", "rules", "r.md"), "rule");
});
afterEach(() => repo.cleanup());

describe("bench worktree", () => {
  it("worktree: removed after success", async () => {
    const seen = await withTaskTree(repo.root, wt, plain, async (p) => {
      expect(existsSync(join(p, "README.md"))).toBe(true);
      expect(existsSync(join(p, ".pairloop", "rules", "r.md"))).toBe(true);
      expect(await list()).toContain(p);
      return "ok";
    });
    expect(seen).toBe("ok");
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
  });

  it("worktree: removed after a throw", async () => {
    await expect(withTaskTree(repo.root, wt, plain, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
  });

  it("worktree: removed when the callback is aborted", async () => {
    const ac = new AbortController();
    const p = withTaskTree(repo.root, wt, plain, (path) => new Promise<void>((_, rej) => {
      writeFile(join(path, "dirty.txt"), "x").then(() => ac.abort());
      ac.signal.addEventListener("abort", () => rej(new Error("aborted")));
    }));
    await expect(p).rejects.toThrow("aborted");
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
  });
});

describe("bench worktree removal failure", () => {
  it("worktree: a refused removal still leaves no registration behind", async () => {
    await expect(
      withTaskTree(repo.root, wt, plain, async (p) => { await execa("git", ["worktree", "lock", p], { cwd: repo.root }); }),
    ).rejects.toThrow();
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
  });
});

describe("bench worktree path guard", () => {
  it("worktree: refuses a worktree outside .pairloop/bench and leaves it registered", async () => {
    const { mkdtemp, realpath } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { addWorktree, removeWorktree } = await import("../../src/git/git.js");
    const outside = join(await realpath(await mkdtemp(join(tmpdir(), "pairloop-outside-"))), "wt");
    await execa("git", ["worktree", "add", "--detach", outside, "HEAD"], { cwd: repo.root });
    try {
      await writeFile(join(outside, "keep.txt"), "x");
      await expect(removeWorktree(repo.root, outside)).rejects.toThrow(/not inside/);
      await expect(addWorktree(repo.root, join(repo.root, "elsewhere"))).rejects.toThrow(/not inside/);
      await expect(removeWorktree(repo.root, join(repo.root, ".pairloop", "bench"))).rejects.toThrow(/not inside/);
      expect(existsSync(join(outside, "keep.txt"))).toBe(true);
      expect(await list()).toContain(outside);
    } finally {
      await execa("git", ["worktree", "remove", "--force", outside], { cwd: repo.root }).catch(() => {});
      await execa("git", ["worktree", "prune"], { cwd: repo.root });
    }
  });

  it("worktree: a relative path means relative to root, whatever the process cwd is", async () => {
    const { addWorktree, removeWorktree } = await import("../../src/git/git.js");
    const bench = join(repo.root, ".pairloop", "bench");
    await mkdir(bench, { recursive: true });
    const cwd = process.cwd();
    process.chdir(bench);
    try {
      // from the cwd this looks inside the bench folder; against root it is outside
      await expect(addWorktree(repo.root, "wt-x")).rejects.toThrow(/not inside/);
      await expect(removeWorktree(repo.root, "wt-x")).rejects.toThrow(/not inside/);
      expect(existsSync(join(repo.root, "wt-x"))).toBe(false);
      expect(existsSync(join(bench, "wt-x"))).toBe(false);
      // and the inside spelling works, landing under root
      await addWorktree(repo.root, ".pairloop/bench/wt-x");
      expect(existsSync(join(bench, "wt-x", "README.md"))).toBe(true);
      await removeWorktree(repo.root, ".pairloop/bench/wt-x");
      expect(existsSync(join(bench, "wt-x"))).toBe(false);
      expect(await list()).not.toContain("wt-x");
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("bench never touches the user's own worktrees", () => {
  // a user worktree whose folder is gone (unmounted disk): git still lists it, and only the user may drop it
  async function strayWorktree() {
    const { mkdtemp, realpath, rename } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-stray-")));
    const stray = join(dir, "wt");
    await execa("git", ["worktree", "add", "--detach", stray, "HEAD"], { cwd: repo.root });
    await rename(stray, join(dir, "moved"));
    expect(await list()).toContain(stray);
    return stray;
  }

  it("worktree: a missing user worktree stays listed after a bench run", async () => {
    const stray = await strayWorktree();
    await withTaskTree(repo.root, wt, plain, async () => "ok");
    expect(await list()).toContain(stray);
  });

  it("worktree: a missing user worktree stays listed after a failed removal, and the bench one is gone", async () => {
    const { addWorktree, removeWorktree } = await import("../../src/git/git.js");
    const stray = await strayWorktree();
    await addWorktree(repo.root, wt);
    await execa("git", ["worktree", "lock", wt], { cwd: repo.root });
    await expect(removeWorktree(repo.root, wt)).rejects.toThrow();
    const after = await list();
    expect(after).toContain(stray);
    expect(after).not.toContain("wt-1");
  });

  it("worktree: the start-up sweep and the exit clean-up leave a missing user worktree listed", async () => {
    const { addWorktree, sweepBenchWorktrees, removeLiveWorktreesSync } = await import("../../src/git/git.js");
    const stray = await strayWorktree();
    await addWorktree(repo.root, wt);
    removeLiveWorktreesSync();
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
    expect(await list()).toContain(stray);
    // a bench worktree left behind by a killed run, folder already gone
    await execa("git", ["worktree", "add", "--detach", wt, "HEAD"], { cwd: repo.root });
    const { rm } = await import("node:fs/promises");
    await rm(wt, { recursive: true, force: true });
    expect(await sweepBenchWorktrees(repo.root)).toBe(1);
    const after = await list();
    expect(after).toContain(stray);
    expect(after).not.toContain("wt-1");
  });
});

describe("bench worktree registration matching", () => {
  it("worktree: a relative gitdir (worktree.useRelativePaths) is matched and its registration dropped", async () => {
    const { readFile, writeFile: wf, rm } = await import("node:fs/promises");
    const { relative } = await import("node:path");
    const { addWorktree, removeWorktree } = await import("../../src/git/git.js");
    await addWorktree(repo.root, wt);
    await execa("git", ["worktree", "lock", wt], { cwd: repo.root });
    const admin = join(repo.root, ".git", "worktrees", "wt-1");
    const target = (await readFile(join(admin, "gitdir"), "utf8")).trim();
    // what git >= 2.48 writes with worktree.useRelativePaths, made by hand so any git version runs this
    await wf(join(admin, "gitdir"), relative(admin, target) + "\n");
    await rm(wt, { recursive: true, force: true });
    await removeWorktree(repo.root, wt).catch(() => {});
    expect(existsSync(admin)).toBe(false);
  });

  it("worktree: a path through a symlinked parent is matched after its folder is gone", async () => {
    const { symlink, rm, mkdtemp, realpath } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { addWorktree, removeWorktree } = await import("../../src/git/git.js");
    const holder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-link-")));
    const link = join(holder, "link");
    await symlink(repo.root, link);
    try {
      const viaLink = join(link, ".pairloop", "bench", "b1", "wt-1");
      await addWorktree(link, viaLink);
      // git refuses to remove a locked worktree, so only our own matching can drop the registration
      await execa("git", ["worktree", "lock", viaLink], { cwd: repo.root });
      await rm(join(repo.root, ".pairloop", "bench", "b1", "wt-1"), { recursive: true, force: true });
      await removeWorktree(link, viaLink).catch(() => {});
      expect(existsSync(join(repo.root, ".git", "worktrees", "wt-1"))).toBe(false);
    } finally {
      await rm(holder, { recursive: true, force: true });
    }
  });
});

describe("bench task trees", () => {
  const git = async (...a: string[]) => (await execa("git", a, { cwd: repo.root })).stdout.trim();
  // c1: a.txt = 1; c2: a.txt = 2 plus test/a.test.js
  async function twoCommits() {
    await writeFile(join(repo.root, "a.txt"), "1");
    await git("add", "-A");
    await git("commit", "-q", "-m", "c1");
    const c1 = await git("rev-parse", "HEAD");
    await writeFile(join(repo.root, "a.txt"), "2");
    await mkdir(join(repo.root, "test"), { recursive: true });
    await writeFile(join(repo.root, "test", "a.test.js"), "hidden body");
    await git("add", "-A");
    await git("commit", "-q", "-m", "c2");
    return { c1, c2: await git("rev-parse", "HEAD") };
  }

  it("a task can start from an older commit", async () => {
    const { c1 } = await twoCommits();
    const task: BenchTask = { ...plain, base: c1 };
    await withTaskTree(repo.root, wt, task, async (tree) => {
      expect(await readFile(join(tree, "a.txt"), "utf8")).toBe("1");
      expect(existsSync(join(tree, ".pairloop", "rules", "r.md"))).toBe(true);
    });
    expect(existsSync(wt)).toBe(false);
    expect(await list()).not.toContain("wt-1");
  });

  it("a task with hidden files runs in a clone outside the repo that can't see later commits", async () => {
    const { c1, c2 } = await twoCommits();
    const task: BenchTask = { ...plain, base: c1, hidden: { from: c2, paths: ["test/a.test.js"] } };
    let where = "";
    await withTaskTree(repo.root, wt, task, async (tree) => {
      where = tree;
      expect(tree.startsWith(join(await realpath(tmpdir()), cloneRootName(), "b1") + sep)).toBe(true);
      expect(tree.startsWith(repo.root)).toBe(false);
      const tg = (...a: string[]) => execa("git", a, { cwd: tree, reject: false });
      expect((await tg("cat-file", "-e", c2)).exitCode).not.toBe(0);
      expect((await tg("cat-file", "-e", c1)).exitCode).toBe(0);
      expect((await tg("log", "--all", "--format=%H")).stdout.trim().split("\n")).not.toContain(c2);
      expect((await tg("remote")).stdout).toBe("");
      expect((await tg("for-each-ref")).stdout).toBe("");
      expect((await tg("rev-parse", "HEAD")).stdout).toBe(c1);
      expect((await tg("status", "--porcelain")).stdout).toBe("");
      expect((await tg("config", "user.name")).stdout).toBe("Pairloop Test");
      expect(existsSync(join(tree, "test", "a.test.js"))).toBe(false);
      expect(await readFile(join(tree, "a.txt"), "utf8")).toBe("1");
      expect(existsSync(join(tree, ".pairloop", "rules", "r.md"))).toBe(true);
      expect(existsSync(wt)).toBe(false);
    });
    expect(existsSync(where)).toBe(false);
    expect(existsSync(`${where}.bundle`)).toBe(false);
    expect(existsSync(dirname(where))).toBe(false);
    expect(await git("for-each-ref", "refs/pairloop")).toBe("");
  });

  it("nothing in the clone's parent folder or the clone names the repo's path", async () => {
    const { c1, c2 } = await twoCommits();
    const { readdir } = await import("node:fs/promises");
    const task: BenchTask = { ...plain, base: c1, hidden: { from: c2, paths: ["a.txt"] } };
    await withTaskTree(repo.root, wt, task, async (tree) => {
      const hits: string[] = [];
      const walk = async (dir: string) => {
        for (const e of await readdir(dir, { withFileTypes: true })) {
          const f = join(dir, e.name);
          if (e.isDirectory()) await walk(f);
          else if (e.isFile() && (await readFile(f)).includes(repo.root)) hits.push(f);
        }
      };
      await walk(dirname(tree));
      expect(hits).toEqual([]);
      expect(await readFile(join(dirname(tree), ".pairloop-bench-clone"), "utf8")).toMatch(/^[0-9a-f]{64}\n$/);
    });
  });

  it("the clone is removed when the callback throws", async () => {
    const { c1, c2 } = await twoCommits();
    const task: BenchTask = { ...plain, base: c1, hidden: { from: c2, paths: ["a.txt"] } };
    let where = "";
    await expect(withTaskTree(repo.root, wt, task, async (tree) => { where = tree; throw new Error("boom"); })).rejects.toThrow("boom");
    expect(existsSync(where)).toBe(false);
  });

  it("the start-up sweep removes a leftover clone and a leftover bundle ref, and leaves other repos' clones alone", async () => {
    const { c1 } = await twoCommits();
    const { addBundleClone, sweepBenchWorktrees } = await import("../../src/git/git.js");
    const mine = await addBundleClone(repo.root, wt, c1);
    await git("update-ref", "refs/pairloop/bench/deadbeef", c1);
    const other = await makeRepo();
    try {
      const h = (await execa("git", ["rev-parse", "HEAD"], { cwd: other.root })).stdout.trim();
      const theirs = await addBundleClone(other.root, join(other.root, ".pairloop", "bench", "b9", "wt-1"), h);
      expect(await sweepBenchWorktrees(repo.root)).toBe(0);
      expect(existsSync(mine)).toBe(false);
      expect(existsSync(theirs)).toBe(true);
      expect(await git("for-each-ref", "refs/pairloop/bench")).toBe("");
      const { removeBundleClone } = await import("../../src/git/git.js");
      await removeBundleClone(other.root, theirs);
      expect(existsSync(theirs)).toBe(false);
    } finally {
      await other.cleanup();
    }
  });

  it("the clone root is a 0700 folder of this user's, and a symlink or a foreign one is refused", async () => {
    const { addBundleClone, sweepBenchWorktrees } = await import("../../src/git/git.js");
    const { c1 } = await twoCommits();
    const realTmp = process.env.TMPDIR;
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "pl-root-")));
    process.env.TMPDIR = scratch;
    try {
      const clone = await addBundleClone(repo.root, wt, c1);
      const root = join(scratch, cloneRootName());
      expect(dirname(dirname(clone))).toBe(root);
      if (process.platform !== "win32") expect((await stat(root)).mode & 0o077).toBe(0);
      const { removeBundleClone } = await import("../../src/git/git.js");
      await removeBundleClone(repo.root, clone);
      // the folder swapped for a symlink to somewhere else: nothing is made or swept through it
      await rm(root, { recursive: true, force: true });
      const elsewhere = join(scratch, "elsewhere");
      await mkdir(elsewhere);
      await symlink(elsewhere, root);
      await expect(addBundleClone(repo.root, wt, c1)).rejects.toThrow(/not a plain directory/);
      await expect(sweepBenchWorktrees(repo.root)).rejects.toThrow(/not a plain directory/);
      expect(await readFile(join(elsewhere, "b1", "wt-1", "README.md"), "utf8").catch(() => null)).toBeNull();
    } finally {
      if (realTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = realTmp;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("removeBundleClone refuses a folder that carries no marker", async () => {
    const { removeBundleClone } = await import("../../src/git/git.js");
    await expect(removeBundleClone(repo.root, repo.root)).rejects.toThrow(/not a pairloop bench clone/);
    await expect(removeBundleClone(repo.root, join(tmpdir(), cloneRootName(), "x", "wt-1"))).rejects.toThrow(/not a pairloop bench clone/);
    expect(existsSync(join(repo.root, "README.md"))).toBe(true);
  });

  it("revealHidden writes the hidden files from their commit", async () => {
    const { c1, c2 } = await twoCommits();
    const task: BenchTask = { ...plain, base: c1, hidden: { from: c2, paths: ["test/a.test.js", "a.txt"] } };
    await withTaskTree(repo.root, wt, task, async (tree) => {
      await revealHidden(repo.root, tree, task.hidden!);
      expect(await readFile(join(tree, "test", "a.test.js"), "utf8")).toBe("hidden body");
      expect(await readFile(join(tree, "a.txt"), "utf8")).toBe("2");
    });
  });

  it("revealHidden refuses a path that leaves the tree", async () => {
    const { c2 } = await twoCommits();
    await expect(revealHidden(repo.root, wt, { from: c2, paths: ["../x"] })).rejects.toThrow(/not inside/);
  });
});
