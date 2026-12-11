import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyFileBlocks, parseFileBlocks } from "../../src/agents/editor.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const root = async () => {
  const d = await mkdtemp(join(tmpdir(), "pairloop-ed-"));
  dirs.push(d);
  return d;
};
const exists = (p: string) => stat(p).then(() => true, () => false);

describe("editor", () => {
  it("editor: parses two blocks", () => {
    const text = "intro\n=== FILE: a.txt ===\nline1\nline2\n=== END FILE ===\nnoise\n=== FILE: src/b.ts ===\nx\n=== END FILE ===\n";
    expect(parseFileBlocks(text)).toEqual([
      { path: "a.txt", content: "line1\nline2" },
      { path: "src/b.ts", content: "x" },
    ]);
  });

  it("editor: writes allowed files and creates directories", async () => {
    const r = await root();
    const res = await applyFileBlocks(r, [{ path: "src\\deep/a.txt", content: "hi" }], ["src/deep/a.txt"]);
    expect(res.written).toEqual(["src/deep/a.txt"]);
    expect(await readFile(join(r, "src/deep/a.txt"), "utf8")).toBe("hi\n");
  });

  it("editor: rejects ../ and absolute paths", async () => {
    const r = await root();
    const paths = ["../x.txt", "a/../../x.txt", "/etc/x.txt", "C:\\x.txt", "c:/x.txt"];
    const res = await applyFileBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected.map((x) => x.path)).toEqual(paths);
    expect(await exists(join(r, "..", "x.txt"))).toBe(false);
  });

  it("editor: rejects files not in allowedPaths but applies the others", async () => {
    const r = await root();
    const res = await applyFileBlocks(r, [{ path: "ok.txt", content: "1" }, { path: "other.txt", content: "2" }], ["./ok.txt"]);
    expect(res.written).toEqual(["ok.txt"]);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]!.path).toBe("other.txt");
    expect(await exists(join(r, "other.txt"))).toBe(false);
  });

  it("editor: refuses .git and .pairloop", async () => {
    const r = await root();
    const paths = [".git/config", ".pairloop/config.yaml", "a/../.git/HEAD"];
    const res = await applyFileBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(3);
    expect(await exists(join(r, ".git"))).toBe(false);
    expect(await exists(join(r, ".pairloop"))).toBe(false);
  });

  it("editor: refuses .GIT and .PairLoop in any case", async () => {
    const r = await root();
    const paths = [".GIT/config", ".PairLoop/x", "a/../.Git/HEAD"];
    const res = await applyFileBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(3);
  });

  it("editor: rejects a symlinked directory pointing outside the root", async () => {
    const r = await root();
    const out = await root();
    await symlink(out, join(r, "link"), "dir");
    const res = await applyFileBlocks(r, [{ path: "link/x.txt", content: "no" }, { path: "link/new/y.txt", content: "no" }], ["link/x.txt", "link/new/y.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(2);
    expect(await exists(join(out, "x.txt"))).toBe(false);
    expect(await exists(join(out, "new"))).toBe(false);
  });

  it("editor: rejects a symlink into .git inside the root", async () => {
    const r = await root();
    await mkdir(join(r, ".git"));
    await symlink(join(r, ".git"), join(r, "g"), "dir");
    const res = await applyFileBlocks(r, [{ path: "g/config", content: "no" }], ["g/config"]);
    expect(res.written).toEqual([]);
    expect(await exists(join(r, ".git/config"))).toBe(false);
  });

  it("editor: rejects a target that is itself a symlink", async () => {
    const r = await root();
    const out = await root();
    await writeFile(join(out, "secret.txt"), "orig");
    await symlink(join(out, "secret.txt"), join(r, "f.txt"));
    const res = await applyFileBlocks(r, [{ path: "f.txt", content: "no" }], ["f.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected[0]!.reason).toContain("symlink");
    expect(await readFile(join(out, "secret.txt"), "utf8")).toBe("orig");
  });

  it("editor: a file containing the END marker is rejected, not truncated", async () => {
    const r = await root();
    const text = "=== FILE: a.md ===\nbefore\n=== END FILE ===\nafter\n=== END FILE ===\n=== FILE: b.txt ===\nok\n=== END FILE ===";
    const res = await applyFileBlocks(r, parseFileBlocks(text), ["a.md", "b.txt"]);
    expect(res.written).toEqual(["b.txt"]);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]!.path).toBe("a.md");
    expect(await exists(join(r, "a.md"))).toBe(false);
  });

  it("editor: a nested FILE header or unclosed block is malformed", async () => {
    const r = await root();
    const text = "=== FILE: a.md ===\nx\n=== FILE: b.md ===\ny\n=== END FILE ===\n=== FILE: c.md ===\nnever closed";
    const res = await applyFileBlocks(r, parseFileBlocks(text), ["a.md", "b.md", "c.md"]);
    expect(res.written).toEqual(["b.md"]);
    expect(res.rejected.map((x) => x.path)).toEqual(["a.md", "c.md"]);
  });

  it("editor: a rewrite keeps the file's mode", async () => {
    if (process.platform === "win32") return;
    const r = await root();
    await writeFile(join(r, "run.sh"), "#!/bin/sh\necho old\n");
    await chmod(join(r, "run.sh"), 0o755);
    const res = await applyFileBlocks(r, [{ path: "run.sh", content: "#!/bin/sh\necho new\n" }], ["run.sh"]);
    expect(res.written).toEqual(["run.sh"]);
    expect((await stat(join(r, "run.sh"))).mode & 0o777).toBe(0o755);
  });

  it("editor: a CRLF reply loses one trailing CR per line", () => {
    const text = "=== FILE: a.txt ===\r\nline1\r\nline2\r\r\n=== END FILE ===\r\n";
    expect(parseFileBlocks(text)).toEqual([{ path: "a.txt", content: "line1\nline2\r" }]);
  });

  it("editor: refuses a .git segment anywhere in the path", async () => {
    const r = await root();
    const paths = ["vendor/.git/config", "a/b/.GIT/hooks/pre-commit"];
    const res = await applyFileBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected.map((x) => x.reason)).toEqual(["protected directory .git/", "protected directory .git/"]);
    expect(await exists(join(r, "vendor"))).toBe(false);
  });

  it("editor: refuses a block for a path the caller marked as refused", async () => {
    const r = await root();
    const res = await applyFileBlocks(r, [{ path: "big.txt", content: "x" }], ["big.txt"], new Map([["big.txt", "too big"]]));
    expect(res.written).toEqual([]);
    expect(res.rejected).toEqual([{ path: "big.txt", reason: "too big" }]);
  });

  it("editor: written file keeps a trailing newline when the original had one, and new files end with one", async () => {
    const r = await root();
    await writeFile(join(r, "with.txt"), "old\n");
    await writeFile(join(r, "without.txt"), "old");
    const res = await applyFileBlocks(
      r,
      [
        { path: "with.txt", content: "new" },
        { path: "without.txt", content: "new" },
        { path: "fresh.txt", content: "new" },
      ],
      ["with.txt", "without.txt", "fresh.txt"],
    );
    expect(res.written).toHaveLength(3);
    expect(await readFile(join(r, "with.txt"), "utf8")).toBe("new\n");
    expect(await readFile(join(r, "without.txt"), "utf8")).toBe("new");
    expect(await readFile(join(r, "fresh.txt"), "utf8")).toBe("new\n");
  });
});
