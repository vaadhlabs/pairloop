import { describe, it, expect, afterEach } from "vitest";
import { mkdir, mkdtemp, writeFile, rm, readFile, access, lstat, readlink, chmod, symlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execa } from "execa";
import { makeRepo } from "../helpers/repo.js";
import { createRunTree, keepRunTree, removeRunTree } from "../../src/worktree/tree.js";
import { removeWorktree, ensureExcludes, removeLiveWorktreesSync } from "../../src/git/git.js";
import { RunRefused } from "../../src/run/refused.js";
import type { Config } from "../../src/config/schema.js";

let cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups) await c();
  cleanups = [];
});
const O = { setupTimeoutS: 30 };
const cfg = (o: Partial<Config["worktree"]> = {}): Config["worktree"] => ({ default: false, setup: null, link: [], ...o });
const git = (root: string, ...a: string[]) => execa("git", a, { cwd: root });
const exists = (p: string) => access(p).then(() => true, () => false);

async function project() {
  const r = await makeRepo();
  cleanups.push(r.cleanup);
  const root = r.root;
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src/a.ts"), "export const a = 1;\n");
  await writeFile(join(root, "src/b.ts"), "export const b = 1;\n");
  await writeFile(join(root, ".gitignore"), ".env\nnode_modules/\n");
  await git(root, "add", "-A");
  await git(root, "commit", "-q", "-m", "files");
  return root;
}

describe("tree", () => {
  it("tree: carries tracked edits, staged edits and untracked files, never ignored ones", async () => {
    const root = await project();
    await writeFile(join(root, "src/a.ts"), "export const a = 2;\n");
    await writeFile(join(root, "src/b.ts"), "export const b = 2;\n");
    await git(root, "add", "src/b.ts");
    await writeFile(join(root, "notes.md"), "hello\n");
    await writeFile(join(root, "run.sh"), "#!/bin/sh\n");
    await chmod(join(root, "run.sh"), 0o755);
    await writeFile(join(root, ".env"), "SECRET=1\n");
    const { path } = await createRunTree(root, "r1", cfg(), O);
    expect(path).toBe(join(root, ".pairloop", "worktrees", "r1"));
    expect(await readFile(join(path, "src/a.ts"), "utf8")).toBe("export const a = 2;\n");
    expect(await readFile(join(path, "src/b.ts"), "utf8")).toBe("export const b = 2;\n");
    expect(await readFile(join(path, "notes.md"), "utf8")).toBe("hello\n");
    expect((await stat(join(path, "run.sh"))).mode & 0o111).not.toBe(0);
    expect(await exists(join(path, ".env"))).toBe(false);
  });

  it("tree: the project's index and HEAD are unchanged after createRunTree", async () => {
    const root = await project();
    await writeFile(join(root, "src/a.ts"), "export const a = 2;\n");
    await writeFile(join(root, "src/b.ts"), "export const b = 2;\n");
    await git(root, "add", "src/b.ts");
    await writeFile(join(root, "notes.md"), "x");
    const before = async () => ({
      head: (await git(root, "rev-parse", "HEAD")).stdout,
      status: (await git(root, "status", "--porcelain", "--untracked-files=all")).stdout,
      staged: (await git(root, "diff", "--cached")).stdout,
      work: await readFile(join(root, "src/a.ts"), "utf8"),
    });
    const b = await before();
    await createRunTree(root, "r1", cfg(), O);
    expect(await before()).toEqual(b);
  });

  it("tree: link makes a symlink to an ignored node_modules and refuses a tracked path", async () => {
    const root = await project();
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, "node_modules/pkg/i.js"), "1");
    await ensureExcludes(root);
    const excludeFile = join(root, ".git/info/exclude");
    const excludeBefore = await readFile(excludeFile, "utf8");
    const { path, notes, links } = await createRunTree(root, "r1", cfg({ link: ["node_modules", "missing"] }), O);
    expect(links).toEqual(["node_modules"]);
    expect(await readFile(excludeFile, "utf8")).toBe(excludeBefore);
    expect((await lstat(join(path, "node_modules"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(path, "node_modules/pkg/i.js"), "utf8")).toBe("1");
    expect(notes.join("\n")).toMatch(/missing/);

    await expect(createRunTree(root, "r2", cfg({ link: ["src"] }), O)).rejects.toBeInstanceOf(RunRefused);
    await expect(createRunTree(root, "r5", cfg({ link: [".pairloop/runs"] }), O)).rejects.toBeInstanceOf(RunRefused);
    await expect(createRunTree(root, "r3", cfg({ link: ["/etc"] }), O)).rejects.toBeInstanceOf(RunRefused);
    await expect(createRunTree(root, "r4", cfg({ link: ["../x"] }), O)).rejects.toBeInstanceOf(RunRefused);
    expect(await exists(join(root, ".pairloop/worktrees/r2"))).toBe(false);
  });

  it("tree: says which nested node_modules aren't linked, unless setup installs them or they are linked", async () => {
    const root = await project();
    for (const d of ["a", "b"]) await mkdir(join(root, "parts", d, "node_modules", "moment"), { recursive: true });
    const said = async (id: string, c: Partial<Config["worktree"]>) => (await createRunTree(root, id, cfg(c), O)).notes.filter((n) => n.startsWith("not linked"));
    expect(await said("r1", { link: ["parts/a/node_modules"] })).toEqual([
      "not linked: parts/b/node_modules. Tests that need it can't run here; add it to worktree.link",
    ]);
    expect(await said("r2", {})).toEqual([
      "not linked: parts/a/node_modules, parts/b/node_modules. Tests that need them can't run here; add them to worktree.link",
    ]);
    expect(await said("r3", { link: ["parts/a/node_modules/", "parts/b/node_modules"] })).toEqual([]);
    expect(await said("r4", { setup: "true" })).toEqual([]);
  });

  it("tree: untracked symlinks are kept only when they point inside the project", async () => {
    const root = await project();
    await symlink("src/a.ts", join(root, "inner"));
    await symlink("/etc/hosts", join(root, "outer"));
    const { path, notes } = await createRunTree(root, "r1", cfg(), O);
    expect(await readlink(join(path, "inner"))).toBe("src/a.ts");
    expect(await exists(join(path, "outer"))).toBe(false);
    expect(notes.join("\n")).toMatch(/outer/);
  });

  it("tree: setup runs in the worktree and its output is kept in notes", async () => {
    const root = await project();
    const { path, notes } = await createRunTree(root, "r1", cfg({ setup: "echo built > made.txt && echo hi" }), O);
    expect(await readFile(join(path, "made.txt"), "utf8")).toMatch(/built/);
    expect(notes.join("\n")).toMatch(/hi/);
  });

  it("tree: failing setup removes the worktree and throws with its output", async () => {
    const root = await project();
    const err = await createRunTree(root, "r1", cfg({ setup: "echo no luck; exit 3" }), O).catch((e) => e);
    expect(err).toBeInstanceOf(RunRefused);
    expect(String(err.message)).toMatch(/no luck/);
    expect(await exists(join(root, ".pairloop/worktrees/r1"))).toBe(false);
    expect((await git(root, "worktree", "list")).stdout).not.toMatch(/r1/);
  });

  it("tree: removeRunTree removes the worktree and its registration, and refuses a path outside .pairloop/worktrees", async () => {
    const root = await project();
    const { path } = await createRunTree(root, "r1", cfg(), O);
    await removeRunTree(root, "r1");
    expect(await exists(path)).toBe(false);
    expect((await git(root, "worktree", "list")).stdout).not.toMatch(/r1/);
    await expect(removeRunTree(root, "../../src")).rejects.toThrow(/not a run id/);
    await expect(removeWorktree(root, join(root, "src"))).rejects.toThrow(/refusing/);
    expect(await exists(join(root, "src/a.ts"))).toBe(true);
  });

  it("tree: carries edits under diff.noprefix, binary edits byte-for-byte, staged-then-edited and deleted files", async () => {
    const root = await project();
    await git(root, "config", "diff.noprefix", "true");
    await git(root, "config", "core.autocrlf", "true");
    const bin = Buffer.from([0, 255, 1, 254, 13, 10, 0, 200]);
    await writeFile(join(root, "img.bin"), Buffer.from([0, 1, 2]));
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "bin");
    await writeFile(join(root, "src/a.ts"), "export const a = 3;\n");
    await writeFile(join(root, "img.bin"), bin);
    await writeFile(join(root, "src/b.ts"), "export const b = 5;\n");
    await git(root, "add", "src/b.ts");
    await writeFile(join(root, "src/b.ts"), "export const b = 6;\n");
    await rm(join(root, "README.md"));
    const { path } = await createRunTree(root, "r1", cfg(), O);
    expect(await readFile(join(path, "src/a.ts"), "utf8")).toBe("export const a = 3;\n");
    expect((await readFile(join(path, "img.bin"))).equals(bin)).toBe(true);
    expect(await readFile(join(path, "src/b.ts"), "utf8")).toBe("export const b = 6;\n");
    expect(await exists(join(path, "README.md"))).toBe(false);
  });

  it("tree: removing the run tree leaves a linked folder and its files intact", async () => {
    const root = await project();
    await mkdir(join(root, "node_modules/pkg"), { recursive: true });
    await writeFile(join(root, "node_modules/pkg/i.js"), "1");
    const { path } = await createRunTree(root, "r1", cfg({ link: ["node_modules"] }), O);
    await writeFile(join(path, "node_modules/pkg/new.js"), "2"); // writes go through to the project's folder
    await removeRunTree(root, "r1");
    expect(await exists(path)).toBe(false);
    expect(await readFile(join(root, "node_modules/pkg/i.js"), "utf8")).toBe("1");
    expect(await readFile(join(root, "node_modules/pkg/new.js"), "utf8")).toBe("2");
  });

  it("tree: a repository with no commits is refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pairloop-unborn-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await execa("git", ["init", "-q"], { cwd: dir });
    await expect(createRunTree(dir, "r1", cfg(), O)).rejects.toThrow(/first commit/);
  });

  it("tree: Ctrl-C during setup reads as interrupted, not as a failed setup", async () => {
    const root = await project();
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error("interrupted")), 300);
    const err = await createRunTree(root, "r1", cfg({ setup: "node -e \"setTimeout(() => {}, 20000)\"" }), { ...O, signal: ac.signal }).catch((e) => e);
    expect(err.message).toBe("interrupted");
    expect(await exists(join(root, ".pairloop/worktrees/r1"))).toBe(false);
  });

  it("tree: setup output is bounded", async () => {
    const root = await project();
    const err = await createRunTree(root, "r1", cfg({ setup: "node -e \"for(let i=0;i<5000;i++)console.log('line'+i);process.exitCode=1\"" }), O).catch((e) => e);
    expect(err.message).toMatch(/line4999/);
    expect(err.message).not.toMatch(/line1\n/);
  });

  it("tree: a directory replaced by a file, and a case-only rename, carry", async () => {
    const root = await project();
    await mkdir(join(root, "d"));
    await writeFile(join(root, "d/x"), "1");
    await writeFile(join(root, "foo.ts"), "old\n");
    await git(root, "add", "-A");
    await git(root, "commit", "-q", "-m", "more");
    await rm(join(root, "d"), { recursive: true });
    await writeFile(join(root, "d"), "now a file");
    await git(root, "mv", "-f", "foo.ts", "Foo.ts");
    await writeFile(join(root, "Foo.ts"), "new\n");
    const { path } = await createRunTree(root, "r1", cfg(), O);
    expect(await readFile(join(path, "d"), "utf8")).toBe("now a file");
    expect(await readFile(join(path, "Foo.ts"), "utf8")).toBe("new\n");
  });

  it("tree: a hard exit removes a run tree and its registration until keepRunTree, and keeps it after", async () => {
    const root = await project();
    const t1 = await createRunTree(root, "r1", cfg(), O);
    removeLiveWorktreesSync();
    expect(await exists(t1.path)).toBe(false);
    expect((await git(root, "worktree", "list")).stdout).not.toMatch(/r1/);

    const t2 = await createRunTree(root, "r2", cfg(), O);
    keepRunTree(root, "r2");
    removeLiveWorktreesSync();
    expect(await exists(join(t2.path, "src/a.ts"))).toBe(true);
    expect((await git(root, "worktree", "list")).stdout).toMatch(/r2/);
    await removeRunTree(root, "r2");
  });

  it("tree: setup that changes tracked files says which, and untracked output isn't listed", async () => {
    const root = await project();
    const setup = `node -e "require('fs').writeFileSync('src/a.ts','x');require('fs').writeFileSync('gen.txt','y')"`;
    const t = await createRunTree(root, "r1", cfg({ setup }), O);
    expect(t.notes.find((n) => n.startsWith("setup changed tracked files"))).toBe(
      "setup changed tracked files: src/a.ts; the run starts after setup, so result.patch leaves these changes out",
    );
    const quiet = await createRunTree(root, "r2", cfg({ setup: "node -e 0" }), O);
    expect(quiet.notes.some((n) => n.startsWith("setup changed"))).toBe(false);
    await removeRunTree(root, "r1");
    await removeRunTree(root, "r2");
  });
});
