import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { diffSince, dropRefsOnExit, keepRefs, patchSince, removeLiveWorktreesSync, snapshot } from "../../src/git/git.js";
import { diffMembers, patchMembers, snapshotMembers, splitMemberPath, type RunMember } from "../../src/run/members.js";
import { createRunTree, keepRunTree, removeRunTree } from "../../src/worktree/tree.js";
import { makeRepo } from "../helpers/repo.js";

let a: Awaited<ReturnType<typeof makeRepo>>;
let b: Awaited<ReturnType<typeof makeRepo>>;
let members: RunMember[];
const gitIn = async (dir: string, ...args: string[]) => (await execa("git", args, { cwd: dir })).stdout.trim();

beforeEach(async () => {
  a = await makeRepo();
  b = await makeRepo();
  members = [
    { name: "api", repo: a.root, tree: a.root, links: [] },
    { name: "web", repo: b.root, tree: b.root, links: [] },
  ];
});

afterEach(async () => {
  await a.cleanup();
  await b.cleanup();
});

describe("member operations", () => {
  it("members: a snapshot is taken in every member's own repo, under the same label", async () => {
    const shas = await snapshotMembers(members, "run1", "start");
    expect(Object.keys(shas)).toEqual(["api", "web"]);
    expect(await gitIn(a.root, "rev-parse", "refs/pairloop/run1/start")).toBe(shas.api);
    expect(await gitIn(b.root, "rev-parse", "refs/pairloop/run1/start")).toBe(shas.web);
    expect(await gitIn(a.root, "cat-file", "-t", shas.api!)).toBe("commit");
  });

  it("members: the diff has one heading per changed member, in member order, with paths from the working folder", async () => {
    const start = await snapshotMembers(members, "run1", "start");
    expect(await diffMembers(members, start)).toBe("");
    await writeFile(join(b.root, "w.txt"), "w\n");
    await writeFile(join(a.root, "README.md"), "# api\n");
    const diff = await diffMembers(members, start);
    expect(diff.match(/^### \w+$/gm)).toEqual(["### api", "### web"]);
    expect(diff).toContain("diff --git a/api/README.md b/api/README.md");
    expect(diff).toContain("+++ b/web/w.txt");
    await rm(join(a.root, "README.md"));
    await execa("git", ["checkout", "--", "README.md"], { cwd: a.root });
    expect((await diffMembers(members, start)).match(/^### \w+$/gm)).toEqual(["### web"]);
  });

  it("members: a single member named \"\" diffs and patches exactly as the repo does on its own", async () => {
    const one: RunMember[] = [{ name: "", repo: a.root, tree: a.root, links: [] }];
    const ref = await snapshot(a.root, "run1", "start");
    await writeFile(join(a.root, "README.md"), "# changed\n");
    await writeFile(join(a.root, "blob.bin"), Buffer.from([0, 255, 1]));
    expect(await diffMembers(one, { "": ref })).toBe(await diffSince(a.root, ref));
    const patches = await patchMembers(one, { "": ref });
    expect(Buffer.compare(Buffer.from(patches[""]!), Buffer.from(await patchSince(a.root, ref)))).toBe(0);
  });

  it("members: each member's patch is relative to its own repo, and empty when it didn't change", async () => {
    const start = await snapshotMembers(members, "run1", "start");
    await mkdir(join(a.root, "src"));
    await writeFile(join(a.root, "src", "x.ts"), "x\n");
    const patches = await patchMembers(members, start);
    expect(Buffer.from(patches.api!).toString()).toMatch(/^diff --git a\/src\/x\.ts b\/src\/x\.ts/);
    expect(patches.web!.length).toBe(0);
  });

  it("members: a path's first segment names its member; a single member named \"\" takes the whole path", () => {
    expect(splitMemberPath(members, "api/src/x.ts")).toEqual({ member: members[0], rel: "src/x.ts" });
    expect(splitMemberPath(members, "web\\a.txt")).toEqual({ member: members[1], rel: "a.txt" });
    expect(splitMemberPath(members, "./web/a.txt")).toEqual({ member: members[1], rel: "a.txt" });
    expect(splitMemberPath(members, "web/src/../a.txt")).toEqual({ member: members[1], rel: "a.txt" });
    expect(splitMemberPath(members, "api//etc/passwd")).toEqual({ member: members[0], rel: "etc/passwd" });
    // nothing that could leave its member, and nothing that names no file in one
    expect(splitMemberPath(members, "web")).toBeNull();
    expect(splitMemberPath(members, "web/")).toBeNull();
    expect(splitMemberPath(members, "api/../../secret.txt")).toBeNull();
    expect(splitMemberPath(members, "api\\..\\x")).toBeNull();
    expect(splitMemberPath(members, "api/C:/x")).toBeNull();
    expect(splitMemberPath(members, "C:/api/x")).toBeNull();
    expect(splitMemberPath(members, "\\api\\x")).toBeNull();
    expect(splitMemberPath(members, "docs/a.txt")).toBeNull();
    expect(splitMemberPath(members, "../api/a.txt")).toBeNull();
    expect(splitMemberPath(members, "/api/a.txt")).toBeNull();
    expect(splitMemberPath(members, "src/x.ts")).toBeNull();
    const one: RunMember[] = [{ name: "", repo: a.root, tree: a.root, links: [] }];
    expect(splitMemberPath(one, "src/x.ts")).toEqual({ member: one[0], rel: "src/x.ts" });
    expect(splitMemberPath(one, "../x.ts")).toBeNull();
    expect(splitMemberPath(one, "src/../../x.ts")).toBeNull();
    expect(splitMemberPath(one, "/etc/passwd")).toBeNull();
    expect(splitMemberPath(one, ".")).toBeNull();
  });
});

describe("member worktrees", () => {
  const cfg = { link: [] as string[], setup: null };
  const base = (folder: string, stem = "shop") => join(folder, ".pairloop", `ws-${stem}`, "worktrees");

  /** A workspace folder (`b` stands in for it) whose file lists `a`. */
  async function wsFolder(stem = "shop"): Promise<string> {
    await writeFile(join(b.root, `${stem}.code-workspace`), "{}");
    return b.root;
  }
  const file = (folder: string, stem = "shop") => join(folder, `${stem}.code-workspace`);
  const trees = (folder: string, stem = "shop", repos = [a.root]) => ({ file: file(folder, stem), dir: base(folder, stem), repos });
  const refused = (at: string, workspace?: ReturnType<typeof trees>) =>
    expect(createRunTree(a.root, "run1", cfg, { setupTimeoutS: 30, at, ...(workspace ? { workspace } : {}) })).rejects.toThrow(/refusing to touch worktree/);

  it("ws tree: a member's worktree is made under the workspace's worktrees folder and removed from there", async () => {
    const folder = await wsFolder();
    const at = join(base(folder), "run1", "api");
    const ws = trees(folder);
    const tree = await createRunTree(a.root, "run1", cfg, { setupTimeoutS: 30, at, workspace: ws });
    expect(tree.path).toBe(at);
    expect(await gitIn(at, "rev-parse", "HEAD")).toBe(await gitIn(a.root, "rev-parse", "HEAD"));
    // nothing is written in the member repo's own tree
    expect(existsSync(join(a.root, ".pairloop"))).toBe(false);
    await removeRunTree(a.root, "run1", { at, workspace: ws });
    expect(existsSync(at)).toBe(false);
    expect(await gitIn(a.root, "worktree", "list")).not.toContain("run1");
  });

  it("ws tree: until its run exists, a hard exit removes a member's worktree and its snapshots; once kept, both stay", async () => {
    const folder = await wsFolder();
    const ws = trees(folder);
    const at = join(base(folder), "run1", "api");
    await createRunTree(a.root, "run1", cfg, { setupTimeoutS: 30, at, workspace: ws });
    await snapshot(at, "run1", "start");
    dropRefsOnExit(a.root, "run1");
    removeLiveWorktreesSync();
    expect(existsSync(at)).toBe(false);
    expect(await gitIn(a.root, "worktree", "list")).not.toContain("run1");
    expect(await gitIn(a.root, "for-each-ref", "refs/pairloop/run1/")).toBe("");
    const kept = join(base(folder), "run2", "api");
    await createRunTree(a.root, "run2", cfg, { setupTimeoutS: 30, at: kept, workspace: ws });
    await snapshot(kept, "run2", "start");
    dropRefsOnExit(a.root, "run2");
    keepRunTree(a.root, "run2", kept);
    keepRefs(a.root, "run2");
    removeLiveWorktreesSync();
    expect(existsSync(kept)).toBe(true);
    expect(await gitIn(a.root, "for-each-ref", "refs/pairloop/run2/")).not.toBe("");
    await removeRunTree(a.root, "run2", { at: kept, workspace: ws });
  });

  it("ws tree: the guard refuses a workspace it wasn't given, a repo that isn't a member, and a folder that isn't that workspace's", async () => {
    const folder = await wsFolder();
    const at = join(base(folder), "run1", "api");
    await refused(at);
    await refused(at, trees(folder, "shop", [b.root]));
    // the folder must be the one the given workspace file names
    const elsewhere = join(folder, "trees");
    await refused(join(elsewhere, "run1", "api"), { ...trees(folder), dir: elsewhere });
    await wsFolder("other");
    await refused(join(base(folder, "other"), "run1", "api"), { ...trees(folder), dir: base(folder, "other") });
    // a ws- folder with no workspace file beside it, or a file that isn't a workspace file
    await refused(join(base(folder, "nope"), "run1", "api"), trees(folder, "nope"));
    await writeFile(join(folder, "team.json"), "{}");
    await mkdir(join(folder, ".pairloop", "ws-team.json"), { recursive: true });
    await refused(join(folder, ".pairloop", "ws-team.json", "worktrees", "run1", "api"), {
      file: join(folder, "team.json"), dir: join(folder, ".pairloop", "ws-team.json", "worktrees"), repos: [a.root],
    });
    // exactly <dir>/<run id>/<member>: not the folder, not the run's folder, nothing deeper
    await refused(base(folder), trees(folder));
    await refused(join(base(folder), "run1"), trees(folder));
    await refused(join(base(folder), "run1", "api", "deeper"), trees(folder));
    expect(await gitIn(a.root, "worktree", "list")).not.toContain("run1");
    expect(await readFile(join(b.root, "shop.code-workspace"), "utf8")).toBe("{}");
  });
});
