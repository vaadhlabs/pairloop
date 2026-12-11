import { access, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as treeMod from "../../src/worktree/tree.js";
import { applyCommand } from "../../src/commands/apply.js";
import { acquireLock, readStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";
import { finishedRun, gitIn } from "./worktree-run.js";

const removal = vi.hoisted(() => ({ fail: false }));
vi.mock("../../src/worktree/tree.js", async (orig) => {
  const real = await orig<typeof import("../../src/worktree/tree.js")>();
  return { ...real, removeRunTree: async (r: string, id: string) => { if (removal.fail) throw new Error("disk says no"); return real.removeRunTree(r, id); } };
});
void treeMod;

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let out: string[];
const exists = (p: string) => access(p).then(() => true, () => false);

beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  out = [];
  for (const m of ["log", "error", "warn"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repo.cleanup();
});

describe("apply", () => {
  it("apply: a clean patch lands in the working tree and the index is unchanged", async () => {
    const { tree, dir } = await finishedRun(root, "r1", { "out.txt": "hello\n", "README.md": "# test\nmore\n" });
    const indexBefore = (await gitIn(root, "ls-files", "-s")).stdout;
    expect(await applyCommand(root, "r1")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("hello\n");
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# test\nmore\n");
    expect((await gitIn(root, "ls-files", "-s")).stdout).toBe(indexBefore);
    expect((await gitIn(root, "status", "--porcelain")).stdout).toContain("?? out.txt");
    expect(await exists(tree)).toBe(false);
    expect((await readStatus(dir)).state).toBe("applied");
    const text = out.join("\n");
    expect(text).toContain("out.txt");
    expect(text).toContain("README.md");
    expect(text).toContain("worktree removed");
    expect((await gitIn(root, "worktree", "list", "--porcelain")).stdout).not.toContain(join(".pairloop", "worktrees", "r1"));
  });

  it("apply: a conflicting user edit writes nothing, prints the 3-way command, exits 1", async () => {
    const { tree, dir } = await finishedRun(root, "r2", { "README.md": "# test\nfrom run\n" });
    await writeFile(join(root, "README.md"), "# test\nfrom user\n");
    expect(await applyCommand(root, "r2")).toBe(1);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# test\nfrom user\n");
    expect(out.join("\n")).toContain("git apply --3way .pairloop/runs/r2/result.patch");
    expect(await exists(tree)).toBe(true);
    expect((await readStatus(dir)).state).toBe("accepted");
  });

  it("apply: a running run is refused", async () => {
    await finishedRun(root, "r3", { "out.txt": "x\n" });
    const release = await acquireLock(root, "r3", { worktree: true, max: 2 });
    try {
      expect(await applyCommand(root, "r3")).toBe(1);
      expect(await exists(join(root, "out.txt"))).toBe(false);
      expect(out.join("\n")).toMatch(/another run is active/);
    } finally {
      await release();
    }
  });

  it("apply: a run whose worktree was deleted still applies its patch", async () => {
    const { tree } = await finishedRun(root, "r4", { "out.txt": "kept\n" });
    await rm(tree, { recursive: true, force: true });
    expect(await applyCommand(root, "r4")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("kept\n");
    expect((await gitIn(root, "worktree", "list", "--porcelain")).stdout).not.toContain(join(".pairloop", "worktrees", "r4"));
  });

  it("apply: applied twice is refused", async () => {
    await finishedRun(root, "r5", { "out.txt": "x\n" });
    expect(await applyCommand(root, "r5")).toBe(0);
    out.length = 0;
    expect(await applyCommand(root, "r5")).toBe(1);
    expect(out.join("\n")).toContain("already applied");
  });

  it("apply: empty patch says nothing to apply", async () => {
    const { tree, dir } = await finishedRun(root, "r6", {});
    expect(await applyCommand(root, "r6")).toBe(0);
    expect(out.join("\n")).toContain("nothing to apply");
    expect(await exists(tree)).toBe(false);
    expect((await readStatus(dir)).state).toBe("applied");
  });

  it("apply: a missing patch is rebuilt from the live worktree", async () => {
    await finishedRun(root, "r7", { "out.txt": "rebuilt\n" }, { patch: false });
    expect(await applyCommand(root, "r7")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("rebuilt\n");
  });

  it("apply: a run in the project's own tree is refused", async () => {
    const { dir } = await finishedRun(root, "r8", { "out.txt": "x\n" });
    const s = await readStatus(dir);
    delete s.worktree;
    const { writeStatus } = await import("../../src/run/store.js");
    await writeStatus(dir, s);
    expect(await applyCommand(root, "r8")).toBe(1);
    expect(out.join("\n")).toContain("own working tree");
  });

  it("apply: warns when HEAD moved but still applies", async () => {
    await finishedRun(root, "r9", { "out.txt": "x\n" });
    await writeFile(join(root, "other.txt"), "o\n");
    await gitIn(root, "add", "other.txt");
    await gitIn(root, "commit", "-q", "-m", "moved");
    expect(await applyCommand(root, "r9")).toBe(0);
    expect(out.join("\n")).toContain("HEAD moved");
  });

  it("apply: apply.whitespace=error doesn't refuse a clean patch", async () => {
    await gitIn(root, "config", "apply.whitespace", "error");
    await finishedRun(root, "w1", { "out.txt": "trailing   \n" });
    expect(await applyCommand(root, "w1")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("trailing   \n");
  });

  it("apply: apply.whitespace=fix doesn't strip whitespace", async () => {
    await gitIn(root, "config", "apply.whitespace", "fix");
    await finishedRun(root, "w2", { "out.txt": "trailing   \n" });
    expect(await applyCommand(root, "w2")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("trailing   \n");
  });

  // Finding: with core.autocrlf=true git apply writes a new text file with CRLF, the user's own convention, and a
  // patch to a file already stored with CRLF applies cleanly. So autocrlf is deliberately not pinned.
  it("apply: core.autocrlf=true applies cleanly and follows the user's line-ending setting", async () => {
    await writeFile(join(root, "old.txt"), "a\r\nb\r\n");
    await gitIn(root, "add", "old.txt");
    await gitIn(root, "commit", "-q", "-m", "crlf");
    await gitIn(root, "config", "core.autocrlf", "true");
    await finishedRun(root, "w3", { "old.txt": "a\r\nb\r\nc\r\n", "new.txt": "x\ny\n" });
    expect(await applyCommand(root, "w3")).toBe(0);
    expect(await readFile(join(root, "old.txt"), "utf8")).toBe("a\r\nb\r\nc\r\n");
    expect(await readFile(join(root, "new.txt"), "utf8")).toBe("x\r\ny\r\n");
  });

  it("apply: two files, the second conflicts: neither is written", async () => {
    await writeFile(join(root, "b.txt"), "base\n");
    await gitIn(root, "add", "b.txt");
    await gitIn(root, "commit", "-q", "-m", "b");
    await finishedRun(root, "c1", { "a.txt": "new\n", "b.txt": "from run\n" });
    await writeFile(join(root, "b.txt"), "from user\n");
    expect(await applyCommand(root, "c1")).toBe(1);
    expect(await exists(join(root, "a.txt"))).toBe(false);
    expect(await readFile(join(root, "b.txt"), "utf8")).toBe("from user\n");
  });

  it("apply: a patch already in the tree (crash after the apply) finishes the run", async () => {
    const { tree, dir } = await finishedRun(root, "k1", { "out.txt": "hello\n" });
    await gitIn(root, "apply", join(dir, "result.patch"));
    expect(await applyCommand(root, "k1")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("hello\n");
    expect(await exists(tree)).toBe(false);
    expect((await readStatus(dir)).state).toBe("applied");
    expect(out.join("\n")).toContain("already in your working tree");
  });

  it("apply: an applied run whose worktree is still there gets it removed", async () => {
    const { tree, dir } = await finishedRun(root, "k2", { "out.txt": "hello\n" }, { state: "applied" });
    expect(await applyCommand(root, "k2")).toBe(0);
    expect(await exists(tree)).toBe(false);
    expect(await exists(join(root, "out.txt"))).toBe(false); // not applied twice
    expect((await readStatus(dir)).reason).toBeUndefined();
  });

  it("apply: a worktree that can't be removed after the patch landed is a warning, run applied", async () => {
    const { dir } = await finishedRun(root, "k3", { "out.txt": "hello\n" });
    removal.fail = true;
    try {
      expect(await applyCommand(root, "k3")).toBe(0);
    } finally {
      removal.fail = false;
    }
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("hello\n");
    const st = await readStatus(dir);
    expect(st.state).toBe("applied");
    expect(st.reason).toContain("could not be removed");
    expect(out.join("\n")).toContain("warning");
    expect(out.join("\n")).not.toContain("worktree removed");
  });

  /** A run whose worktree is gone, so apply takes its saved result.patch as it is. */
  async function handPatch(id: string, patch: string) {
    const r = await finishedRun(root, id, {});
    await writeFile(join(r.dir, "result.patch"), patch);
    await rm(r.tree, { recursive: true, force: true });
    return r;
  }
  const newFile = (path: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\nindex 0000000..d00491f\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+1\n`;
  const newLink = (path: string, target: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 120000\nindex 0000000..d00491f\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${target}\n\\ No newline at end of file\n`;

  it("apply: a patch touching .pairloop/ is refused, nothing written", async () => {
    const { dir } = await handPatch("s1", newFile("ok.txt") + newFile(".pairloop/config.yaml"));
    expect(await applyCommand(root, "s1")).toBe(1);
    expect(await exists(join(root, "ok.txt"))).toBe(false);
    expect(await exists(join(root, ".pairloop", "config.yaml"))).toBe(false);
    expect(out.join("\n")).toContain(".pairloop/config.yaml");
    expect((await readStatus(dir)).state).toBe("accepted");
  });

  it("apply: a patch touching a .git path at any depth is refused", async () => {
    await handPatch("s2", newFile("sub/.git/hooks/pre-commit"));
    expect(await applyCommand(root, "s2")).toBe(1);
    expect(await exists(join(root, "sub"))).toBe(false);
    expect(out.join("\n")).toContain(".git");
  });

  it("apply: a symlink with an absolute target is refused", async () => {
    await handPatch("s3", newLink("ln", "/etc/passwd"));
    expect(await applyCommand(root, "s3")).toBe(1);
    expect(await exists(join(root, "ln"))).toBe(false);
    expect(out.join("\n")).toContain("symlink");
  });

  it("apply: a symlink that resolves outside the project is refused; one inside is fine", async () => {
    await handPatch("s4", newLink("sub/ln", "../../x"));
    expect(await applyCommand(root, "s4")).toBe(1);
    await handPatch("s5", newLink("sub/ok", "../README.md"));
    expect(await applyCommand(root, "s5")).toBe(0);
  });

  it("apply: a rebuilt patch is scanned too", async () => {
    const { tree } = await finishedRun(root, "s6", {}, { patch: false });
    const { symlink } = await import("node:fs/promises");
    await symlink("/etc/passwd", join(tree, "ln"));
    expect(await applyCommand(root, "s6")).toBe(1);
    expect(await exists(join(root, "ln"))).toBe(false);
  });

  it("apply: a live worktree is applied as it is now, not as the saved patch had it", async () => {
    const { tree, dir } = await finishedRun(root, "w1", { "out.txt": "when the run ended\n" });
    await writeFile(join(tree, "out.txt"), "edited in the kept worktree\n");
    expect(await applyCommand(root, "w1")).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("edited in the kept worktree\n");
    expect(out.join("\n")).toContain("changed since result.patch was written");
    expect((await readStatus(dir)).state).toBe("applied");
  });

  it("apply: a run in the project's own tree holding .pairloop/lock refuses the apply, nothing written", async () => {
    const { tree, dir } = await finishedRun(root, "l1", { "out.txt": "x\n" });
    const release = await acquireLock(root, "main-run");
    try {
      expect(await applyCommand(root, "l1")).toBe(1);
    } finally {
      await release();
    }
    expect(out.join("\n")).toContain("main-run");
    expect(await exists(join(root, "out.txt"))).toBe(false);
    expect(await exists(tree)).toBe(true);
    expect((await readStatus(dir)).state).toBe("accepted");
    // and the apply let go of both locks
    expect(await exists(join(root, ".pairloop", "locks", "l1"))).toBe(false);
    expect(await applyCommand(root, "l1")).toBe(0);
    expect(await exists(join(root, ".pairloop", "lock"))).toBe(false);
  });

  it("apply: bad run ids are refused", async () => {
    expect(await applyCommand(root, "../x")).toBe(1);
    expect(await applyCommand(root, "*")).toBe(1);
    expect(out.join("\n")).toContain("no run named");
  });

  it("apply: a rename out of .pairloop/ is refused (numstat names only the destination)", async () => {
    const patch = "diff --git a/.pairloop/a.txt b/ok.txt\nsimilarity index 100%\nrename from .pairloop/a.txt\nrename to ok.txt\n";
    await handPatch("n1", patch);
    expect(await applyCommand(root, "n1")).toBe(1);
    expect(out.join("\n")).toContain("by hand");
    await handPatch("n2", "diff --git a/README.md b/c.md\nsimilarity index 100%\ncopy from README.md\ncopy to c.md\n");
    expect(await applyCommand(root, "n2")).toBe(1);
    expect(await exists(join(root, "c.md"))).toBe(false);
  });

  it("apply: a quoted non-ASCII symlink name with an outward target is refused", async () => {
    await handPatch("q1", newLink('"sub/\\303\\251"', "../../x").replace(/ b\/"sub/, ' "b/sub').replace(/\+\+\+ b\/"sub\/\\303\\251"/, '+++ "b/sub/\\303\\251"'));
    expect(await applyCommand(root, "q1")).toBe(1);
    expect(out.join("\n")).toContain("sub/é");
    expect(await exists(join(root, "sub"))).toBe(false);
  });

  it("apply: a name with a space and an outward target is refused", async () => {
    const p = "diff --git a/sub/a b b/sub/a b\nnew file mode 120000\nindex 0000000..d00491f\n--- /dev/null\n+++ b/sub/a b\t\n@@ -0,0 +1 @@\n+../../x\n\\ No newline at end of file\n";
    await handPatch("q2", p);
    expect(await applyCommand(root, "q2")).toBe(1);
    expect(out.join("\n")).toContain("sub/a b");
  });

  it("apply: no 'worktree removed' when the removal just warned (nothing to apply)", async () => {
    await finishedRun(root, "q3", {});
    removal.fail = true;
    try {
      expect(await applyCommand(root, "q3")).toBe(0);
    } finally {
      removal.fail = false;
    }
    expect(out.join("\n")).toContain("nothing to apply");
    expect(out.join("\n")).not.toContain("worktree removed");
  });
});
