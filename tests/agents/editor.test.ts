import { afterEach, describe, expect, it } from "vitest";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { applyBlocks, applyPairs, parseBlocks } from "../../src/agents/editor.js";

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
    expect(parseBlocks(text)).toEqual([
      { path: "a.txt", content: "line1\nline2" },
      { path: "src/b.ts", content: "x" },
    ]);
  });

  it("editor: writes allowed files and creates directories", async () => {
    const r = await root();
    const res = await applyBlocks(r, [{ path: "src\\deep/a.txt", content: "hi" }], ["src/deep/a.txt"]);
    expect(res.written).toEqual(["src/deep/a.txt"]);
    expect(await readFile(join(r, "src/deep/a.txt"), "utf8")).toBe("hi\n");
  });

  it("editor: rejects ../ and absolute paths", async () => {
    const r = await root();
    const paths = ["../x.txt", "a/../../x.txt", "/etc/x.txt", "C:\\x.txt", "c:/x.txt"];
    const res = await applyBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected.map((x) => x.path)).toEqual(paths);
    expect(await exists(join(r, "..", "x.txt"))).toBe(false);
  });

  it("editor: a file not in allowedPaths is rejected, and then nothing in the answer is written", async () => {
    const r = await root();
    const res = await applyBlocks(r, [{ path: "ok.txt", content: "1" }, { path: "other.txt", content: "2" }], ["./ok.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toEqual([{ path: "other.txt", reason: "not in the allowed paths" }]);
    expect(await exists(join(r, "other.txt"))).toBe(false);
    expect(await exists(join(r, "ok.txt"))).toBe(false);
  });

  it("editor: refuses .git and .pairloop", async () => {
    const r = await root();
    const paths = [".git/config", ".pairloop/config.yaml", "a/../.git/HEAD"];
    const res = await applyBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(3);
    expect(await exists(join(r, ".git"))).toBe(false);
    expect(await exists(join(r, ".pairloop"))).toBe(false);
  });

  it("editor: refuses .GIT and .PairLoop in any case", async () => {
    const r = await root();
    const paths = [".GIT/config", ".PairLoop/x", "a/../.Git/HEAD"];
    const res = await applyBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(3);
  });

  it("editor: rejects a symlinked directory pointing outside the root", async () => {
    const r = await root();
    const out = await root();
    await symlink(out, join(r, "link"), "dir");
    const res = await applyBlocks(r, [{ path: "link/x.txt", content: "no" }, { path: "link/new/y.txt", content: "no" }], ["link/x.txt", "link/new/y.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(2);
    expect(await exists(join(out, "x.txt"))).toBe(false);
    expect(await exists(join(out, "new"))).toBe(false);
  });

  it("editor: rejects a symlink into .git inside the root", async () => {
    const r = await root();
    await mkdir(join(r, ".git"));
    await symlink(join(r, ".git"), join(r, "g"), "dir");
    const res = await applyBlocks(r, [{ path: "g/config", content: "no" }], ["g/config"]);
    expect(res.written).toEqual([]);
    expect(await exists(join(r, ".git/config"))).toBe(false);
  });

  it("editor: rejects a target that is itself a symlink", async () => {
    const r = await root();
    const out = await root();
    await writeFile(join(out, "secret.txt"), "orig");
    await symlink(join(out, "secret.txt"), join(r, "f.txt"));
    const res = await applyBlocks(r, [{ path: "f.txt", content: "no" }], ["f.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected[0]!.reason).toContain("symlink");
    expect(await readFile(join(out, "secret.txt"), "utf8")).toBe("orig");
  });

  it("editor: a file containing the END marker is rejected, not truncated", async () => {
    const r = await root();
    const text = "=== FILE: a.md ===\nbefore\n=== END FILE ===\nafter\n=== END FILE ===\n=== FILE: b.txt ===\nok\n=== END FILE ===";
    expect(parseBlocks(text)).toEqual([
      { path: "a.md", content: "before", malformed: "content contains the END FILE marker; block is ambiguous" },
      { path: "b.txt", content: "ok" },
    ]);
    const res = await applyBlocks(r, parseBlocks(text), ["a.md", "b.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(1);
    expect(res.rejected[0]!.path).toBe("a.md");
    expect(await exists(join(r, "a.md"))).toBe(false);
  });

  it("editor: a nested FILE header or unclosed block is malformed", async () => {
    const r = await root();
    const text = "=== FILE: a.md ===\nx\n=== FILE: b.md ===\ny\n=== END FILE ===\n=== FILE: c.md ===\nnever closed";
    expect(parseBlocks(text)).toEqual([
      { path: "a.md", content: "x", malformed: "nested FILE header inside a block" },
      { path: "b.md", content: "y" },
      { path: "c.md", content: "", malformed: "block never closed" },
    ]);
    const res = await applyBlocks(r, parseBlocks(text), ["a.md", "b.md", "c.md"]);
    expect(res.written).toEqual([]);
    expect(res.rejected.map((x) => x.path)).toEqual(["a.md", "c.md"]);
  });

  it("editor: a rewrite keeps the file's mode", async () => {
    if (process.platform === "win32") return;
    const r = await root();
    await writeFile(join(r, "run.sh"), "#!/bin/sh\necho old\n");
    await chmod(join(r, "run.sh"), 0o755);
    const res = await applyBlocks(r, [{ path: "run.sh", content: "#!/bin/sh\necho new\n" }], ["run.sh"]);
    expect(res.written).toEqual(["run.sh"]);
    expect((await stat(join(r, "run.sh"))).mode & 0o777).toBe(0o755);
  });

  it("editor: a CRLF reply loses one trailing CR per line", () => {
    const text = "=== FILE: a.txt ===\r\nline1\r\nline2\r\r\n=== END FILE ===\r\n";
    expect(parseBlocks(text)).toEqual([{ path: "a.txt", content: "line1\nline2\r" }]);
  });

  it("editor: refuses a .git segment anywhere in the path", async () => {
    const r = await root();
    const paths = ["vendor/.git/config", "a/b/.GIT/hooks/pre-commit"];
    const res = await applyBlocks(r, paths.map((path) => ({ path, content: "no" })), paths);
    expect(res.written).toEqual([]);
    expect(res.rejected.map((x) => x.reason)).toEqual(["protected directory .git/", "protected directory .git/"]);
    expect(await exists(join(r, "vendor"))).toBe(false);
  });

  it("editor: refuses a block for a path the caller marked as refused", async () => {
    const r = await root();
    const res = await applyBlocks(r, [{ path: "big.txt", content: "x" }], ["big.txt"], new Map([["big.txt", "too big"]]));
    expect(res.written).toEqual([]);
    expect(res.rejected).toEqual([{ path: "big.txt", reason: "too big" }]);
  });

  it("editor: written file keeps a trailing newline when the original had one, and new files end with one", async () => {
    const r = await root();
    await writeFile(join(r, "with.txt"), "old\n");
    await writeFile(join(r, "without.txt"), "old");
    const res = await applyBlocks(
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

// ---- search-and-replace edits -------------------------------------------------------------------

const edit = (path: string, ...pairs: Array<[string, string]>) =>
  `=== EDIT: ${path} ===\n${pairs.map(([a, b]) => `<<<<<<< SEARCH\n${a}${a ? "\n" : ""}=======\n${b}${b ? "\n" : ""}>>>>>>> REPLACE\n`).join("")}=== END EDIT ===\n`;

describe("editor: EDIT blocks", () => {
  it("parses pairs in order, an empty REPLACE, and FILE-looking text inside a pair as text", () => {
    const text = `note\n${edit("a.ts", ["x = 1", "x = 2"], ["gone", ""], ["=== FILE: b.ts ===", "=== FILE: c.ts ===\n=== END FILE ==="])}tail`;
    expect(parseBlocks(text)).toEqual([
      {
        path: "a.ts",
        pairs: [
          { search: ["x = 1"], replace: ["x = 2"], fence: 7 },
          { search: ["gone"], replace: [], fence: 7 },
          { search: ["=== FILE: b.ts ==="], replace: ["=== FILE: c.ts ===", "=== END FILE ==="], fence: 7 },
        ],
      },
    ]);
  });

  it("names a malformed EDIT block", () => {
    const cases: Array<[string, string]> = [
      ["=== EDIT: a.ts ===\n<<<<<<< SEARCH\nx\n>>>>>>> REPLACE\n=== END EDIT ===", "missing ======="],
      ["=== EDIT: a.ts ===\n<<<<<<< SEARCH\nx\n=======\ny\n", "a SEARCH/REPLACE pair never closed"],
      // END EDIT before the divider isn't the forgiven slip: the pair has no REPLACE side to close
      ["=== EDIT: a.ts ===\n<<<<<<< SEARCH\nx\n=== END EDIT ===", "a SEARCH/REPLACE pair never closed"],
      ["=== EDIT: a.ts ===\n=======\n=== END EDIT ===", "======= before <<<<<<< SEARCH"],
      ["=== EDIT: a.ts ===\n<<<<<<< SEARCH\nx\n=======\ny\n>>>>>>> REPLACE\n", "block never closed"],
      ["=== EDIT: a.ts ===\nI changed it\n=== END EDIT ===", "no SEARCH/REPLACE pair"],
    ];
    for (const [text, why] of cases) {
      const [b] = parseBlocks(text);
      expect(b, text).toMatchObject({ path: "a.ts", malformed: expect.stringContaining(why) });
    }
  });

  it("forgives a pair that never closes when its block's END EDIT follows: Raj's fix-2 answer applies", async () => {
    const answer = await readFile(new URL("../fixtures/endpoint/fix-2-unclosed-pair.txt", import.meta.url), "utf8");
    const blocks = parseBlocks(answer);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).not.toHaveProperty("malformed");
    expect(blocks[0]).toMatchObject({ path: "admit-mock/README.md", pairs: [{ fence: 7 }] });
    const r = await root();
    await mkdir(join(r, "admit-mock"));
    const before = "# admit mock\n\n## Tests\n\n`npm test` checks the mock's answers against the OpenAPI file, with every\nfield it sends required to be one the file names.\n\n## License\n";
    await writeFile(join(r, "admit-mock", "README.md"), before);
    const res = await applyBlocks(r, blocks, ["admit-mock/README.md"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "admit-mock", "README.md"), "utf8")).toBe(
      "# admit mock\n\n## Tests\n\n`cd admit-mock && npm test` checks the mock's answers against the OpenAPI file,\nwith every field it sends required to be one the file names. The repo-level\n`npm test` also runs the vitest-based packages, so run `pnpm install` at the\nrepo root first.\n\n## License\n",
    );
  });

  it("the forgiving END EDIT is the last one before the next block header; earlier ones are text, and the next block parses", () => {
    const text = [
      "=== EDIT: a.md ===", "<<<<<<< SEARCH", "x", "=======", "y", "=== END EDIT ===", "z", "=== END EDIT ===",
      "=== FILE: b.md ===", "B", "=== END FILE ===",
    ].join("\n");
    expect(parseBlocks(text)).toEqual([
      { path: "a.md", pairs: [{ search: ["x"], replace: ["y", "=== END EDIT ===", "z"], fence: 7 }] },
      { path: "b.md", content: "B" },
    ]);
    // a second pair in the same block that never closes is forgiven the same way
    const two = "=== EDIT: a.md ===\n<<<<<<< SEARCH\na\n=======\nb\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nc\n=======\nd\n=== END EDIT ===\n";
    expect(parseBlocks(two)).toEqual([{ path: "a.md", pairs: [{ search: ["a"], replace: ["b"], fence: 7 }, { search: ["c"], replace: ["d"], fence: 7 }] }]);
  });

  it("a pair that closes keeps END EDIT inside it as text, at the default fence too", () => {
    const text = "=== EDIT: a.md ===\n<<<<<<< SEARCH\nx\n=======\n=== END EDIT ===\ny\n>>>>>>> REPLACE\n=== END EDIT ===\n";
    expect(parseBlocks(text)).toEqual([{ path: "a.md", pairs: [{ search: ["x"], replace: ["=== END EDIT ===", "y"], fence: 7 }] }]);
  });

  it("one pair changes only those lines of a 30 KB file; the rest is byte-identical and the mode is kept", async () => {
    const r = await root();
    const lines = Array.from({ length: 1000 }, (_, i) => `  line ${i} ${"x".repeat(20)};`);
    const before = lines.join("\n") + "\n";
    expect(before.length).toBeGreaterThan(30_000);
    await writeFile(join(r, "big.ts"), before);
    await chmod(join(r, "big.ts"), 0o755);
    const res = await applyBlocks(r, parseBlocks(edit("big.ts", [`${lines[499]}\n${lines[500]}`, `${lines[499]}\n  added();\n${lines[500]}`])), ["big.ts"]);
    expect(res).toEqual({ written: ["big.ts"], rejected: [], failed: [] });
    const after = await readFile(join(r, "big.ts"), "utf8");
    expect(after).toBe([...lines.slice(0, 500), "  added();", ...lines.slice(500)].join("\n") + "\n");
    if (process.platform !== "win32") expect((await stat(join(r, "big.ts"))).mode & 0o777).toBe(0o755);
  });

  it("several pairs, and two EDIT blocks for one file, apply in order, each against the last result", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "one\ntwo\nthree\n");
    const text = edit("a.txt", ["one", "1"], ["1\ntwo", "1\n2"]) + edit("a.txt", ["2\nthree", "2\n3"]);
    const res = await applyBlocks(r, parseBlocks(text), ["a.txt"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "a.txt"), "utf8")).toBe("1\n2\n3\n");
  });

  it("a CRLF file matches LF SEARCH text and stays CRLF", async () => {
    const r = await root();
    await writeFile(join(r, "w.txt"), "a\r\nb\r\nc\r\n");
    const res = await applyBlocks(r, parseBlocks(edit("w.txt", ["b", "B\nb2"])), ["w.txt"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "w.txt"), "utf8")).toBe("a\r\nB\r\nb2\r\nc\r\n");
  });

  it("trailing whitespace is forgiven on the second try; indentation is not", async () => {
    const r = await root();
    await writeFile(join(r, "a.py"), "def f():  \n    return 1\t\n");
    const ok = await applyBlocks(r, parseBlocks(edit("a.py", ["def f():\n    return 1", "def f():\n    return 2"])), ["a.py"]);
    expect(ok.rejected).toEqual([]);
    expect(await readFile(join(r, "a.py"), "utf8")).toBe("def f():\n    return 2\n");
    const bad = await applyBlocks(r, parseBlocks(edit("a.py", ["  return 2", "  return 3"])), ["a.py"]);
    expect(bad).toEqual({ written: [], rejected: [{ path: "a.py", reason: "the SEARCH text isn't in a.py", search: "  return 2" }], failed: [] });
  });

  it("zero or two matches reject the answer and write nothing, a new file included", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "x\ny\nx\n");
    const text = `=== FILE: new.txt ===\nnew\n=== END FILE ===\n${edit("a.txt", ["x", "z"])}${edit("a.txt", ["nope", "z"])}`;
    const res = await applyBlocks(r, parseBlocks(text), ["a.txt", "new.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toEqual([
      { path: "a.txt", reason: "the SEARCH text appears 2 times in a.txt; include more surrounding lines", search: "x" },
      { path: "a.txt", reason: "not checked: an earlier block for this path failed" },
    ]);
    expect(await readFile(join(r, "a.txt"), "utf8")).toBe("x\ny\nx\n");
    expect(await exists(join(r, "new.txt"))).toBe(false);
  });

  it("a new FILE and an EDIT in one answer both apply", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "keep\nold\n");
    const res = await applyBlocks(r, parseBlocks(`=== FILE: src/new.txt ===\nnew\n=== END FILE ===\n${edit("a.txt", ["old", "new"])}`), ["a.txt", "src/new.txt"]);
    expect(res).toEqual({ written: ["src/new.txt", "a.txt"], rejected: [], failed: [] });
    expect(await readFile(join(r, "a.txt"), "utf8")).toBe("keep\nnew\n");
  });

  it("an empty REPLACE deletes the lines; an empty SEARCH or a missing file is refused", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "a\nb\nc\n");
    expect((await applyBlocks(r, parseBlocks(edit("a.txt", ["b", ""])), ["a.txt"])).rejected).toEqual([]);
    expect(await readFile(join(r, "a.txt"), "utf8")).toBe("a\nc\n");
    const empty = await applyBlocks(r, parseBlocks(edit("a.txt", ["", "x"])), ["a.txt"]);
    expect(empty.rejected).toEqual([{ path: "a.txt", reason: "an empty SEARCH; copy the lines to change from a.txt", search: "" }]);
    const missing = await applyBlocks(r, parseBlocks(edit("nope.txt", ["a", "b"])), ["nope.txt"]);
    expect(missing.rejected).toEqual([{ path: "nope.txt", reason: "nope.txt doesn't exist; create it with a FILE block" }]);
  });

  it("an EDIT is refused exactly as a FILE is: not allowed, marked refused, .git, outside the root", async () => {
    const r = await root();
    await writeFile(join(r, "big.txt"), "a\n");
    const paths = ["other.txt", "big.txt", ".git/config", "../x.txt"];
    const asEdit = await applyBlocks(r, parseBlocks(paths.map((p) => edit(p, ["a", "b"])).join("")), ["big.txt", ".git/config", "../x.txt"], new Map([["big.txt", "too big"]]));
    const asFile = await applyBlocks(r, paths.map((path) => ({ path, content: "b" })), ["big.txt", ".git/config", "../x.txt"], new Map([["big.txt", "too big"]]));
    expect(asEdit.rejected).toEqual(asFile.rejected);
    expect(asEdit.rejected.map((x) => x.reason)).toEqual(["not in the allowed paths", "too big", "protected directory .git/", "outside the project root"]);
    expect(await readFile(join(r, "big.txt"), "utf8")).toBe("a\n");
  });
});


// ---- review fixes: fences, encodings, writes, every failure -------------------------------------

/** An EDIT block whose pairs use a fence of `n` characters. */
const fenced = (n: number, path: string, ...pairs: Array<[string, string]>) =>
  `=== EDIT: ${path} ===\n${pairs
    .map(([a, b]) => `${"<".repeat(n)} SEARCH\n${a}${a ? "\n" : ""}${"=".repeat(n)}\n${b}${b ? "\n" : ""}${">".repeat(n)} REPLACE\n`)
    .join("")}=== END EDIT ===\n`;

describe("editor: fence length", () => {
  it("a longer fence makes 7-character marker lines, block markers and END EDIT plain text inside a pair", () => {
    const inner = "<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n=== END EDIT ===\n=== FILE: x.ts ===";
    expect(parseBlocks(fenced(8, "a.md", ["intro", `intro\n${inner}`]))).toEqual([
      { path: "a.md", pairs: [{ search: ["intro"], replace: ["intro", ...inner.split("\n")], fence: 8 }] },
    ]);
  });

  it("only a divider and REPLACE of the SEARCH's own length close it; other lengths are text", () => {
    const text = "=== EDIT: a.md ===\n<<<<<<<<< SEARCH\n========\n==========\n=========\n>>>>>>>> REPLACE\n>>>>>>>>> REPLACE\n=== END EDIT ===\n";
    expect(parseBlocks(text)).toEqual([{ path: "a.md", pairs: [{ search: ["========", "=========="], replace: [">>>>>>>> REPLACE"], fence: 9 }] }]);
  });

  it("a REPLACE holding default-length markers is malformed with the default fence, never split, and applies with a longer one", async () => {
    const r = await root();
    await writeFile(join(r, "help.md"), "Use this:\nTODO\n");
    const example = "<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE";
    const short = parseBlocks(fenced(7, "help.md", ["TODO", example]));
    expect(short).toHaveLength(1);
    expect(short[0]).toMatchObject({ path: "help.md", malformed: expect.any(String) });
    expect((await applyBlocks(r, short, ["help.md"])).written).toEqual([]);
    const res = await applyBlocks(r, parseBlocks(fenced(8, "help.md", ["TODO", example])), ["help.md"]);
    expect(res).toEqual({ written: ["help.md"], rejected: [], failed: [] });
    expect(await readFile(join(r, "help.md"), "utf8")).toBe(`Use this:\n${example}\n`);
  });

  it("a 7-character setext underline: the default fence is reported malformed, a longer one edits it", async () => {
    const r = await root();
    await writeFile(join(r, "README.md"), "Title\n=======\n\nBody\n");
    const short = parseBlocks(fenced(7, "README.md", ["Title\n=======", "New title\n========="]));
    expect(short[0]).toMatchObject({ malformed: expect.stringContaining("=======") });
    const res = await applyBlocks(r, parseBlocks(fenced(10, "README.md", ["Title\n=======", "New title\n========="])), ["README.md"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "README.md"), "utf8")).toBe("New title\n=========\n\nBody\n");
  });

  it("edits pairloop's own editing instructions, which are full of default-length markers", async () => {
    const r = await root();
    const source = await readFile(join(import.meta.dirname, "../../src/agents/endpoint.ts"), "utf8");
    await writeFile(join(r, "endpoint.ts"), source);
    const search = "=== EDIT: <path> ===\n<<<<<<< SEARCH\n<lines copied exactly from the current file>\n=======";
    const replace = "=== EDIT: <path> ===\n<<<<<<< SEARCH\n<the lines to change, copied exactly>\n=======";
    expect(source).toContain(search);
    const res = await applyBlocks(r, parseBlocks(fenced(8, "endpoint.ts", [search, replace])), ["endpoint.ts"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "endpoint.ts"), "utf8")).toBe(source.replace(search, replace));
  });

  it("a marker line elsewhere in the file (a setext underline) doesn't stop an edit to another line, at fence 7 or 8", async () => {
    const r = await root();
    await writeFile(join(r, "README.md"), "Title\n=======\nbody\n");
    for (const n of [7, 8]) {
      const res = await applyBlocks(r, parseBlocks(fenced(n, "README.md", ["body", "text"])), ["README.md"]);
      expect(res).toEqual({ written: ["README.md"], rejected: [], failed: [] });
      expect(await readFile(join(r, "README.md"), "utf8")).toBe("Title\n=======\ntext\n");
      await writeFile(join(r, "README.md"), "Title\n=======\nbody\n");
    }
  });

  it("a bare divider line alone never refuses: a setext file accepts edits to its body and its title at fence 7", () => {
    const text = "Title\n=======\nbody\n";
    expect(applyPairs(text, "a.md", [{ search: ["body"], replace: ["text"], fence: 7 }])).toEqual({ text: "Title\n=======\ntext\n", rejected: [] });
    expect(applyPairs(text, "a.md", [{ search: ["Title"], replace: ["Name"], fence: 7 }])).toEqual({ text: "Name\n=======\nbody\n", rejected: [] });
  });

  it("a file with an OPEN marker line refuses at that fence and accepts at a longer one", () => {
    const text = "intro\n<<<<<<< SEARCH\nbody\n";
    const pair = (fence: number) => ({ search: ["body"], replace: ["text"], fence });
    const why = "a.md contains a line that matches this pair's markers; use a longer fence";
    expect(applyPairs(text, "a.md", [pair(7)])).toEqual({ text, rejected: [{ path: "a.md", reason: why, search: "body" }] });
    expect(applyPairs(text, "a.md", [pair(8)])).toEqual({ text: "intro\n<<<<<<< SEARCH\ntext\n", rejected: [] });
  });

  it("a CLOSE marker line in the file refuses too", () => {
    const text = "intro\n>>>>>>> REPLACE\nbody\n";
    expect(applyPairs(text, "a.md", [{ search: ["body"], replace: ["x"], fence: 7 }]).rejected).toHaveLength(1);
  });

  it("a merge-conflict style `<<<<<<< HEAD` line is not a marker", () => {
    const text = "<<<<<<< HEAD\nbody\n";
    expect(applyPairs(text, "a.md", [{ search: ["body"], replace: ["x"], fence: 7 }])).toEqual({ text: "<<<<<<< HEAD\nx\n", rejected: [] });
  });

  it("a REPLACE holding a full default-fence example is split into two pairs, and refused when the file already holds such an example", async () => {
    const r = await root();
    const doc = "Title\nExample:\n<<<<<<< SEARCH\nold\n=======\nnew\n>>>>>>> REPLACE\n";
    await writeFile(join(r, "help.md"), doc);
    // meant as one pair (Title -> Title plus a second example), it parses as Title -> Title2 and old -> older
    const split = parseBlocks(fenced(7, "help.md", ["Title", "Title2\n>>>>>>> REPLACE\n<<<<<<< SEARCH\nold\n=======\nolder"]));
    expect(split).toMatchObject([{ path: "help.md", pairs: [{ search: ["Title"] }, { search: ["old"] }] }]);
    expect(split[0]).not.toHaveProperty("malformed");
    const res = await applyBlocks(r, split, ["help.md"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toHaveLength(2);
    expect(await readFile(join(r, "help.md"), "utf8")).toBe(doc);
  });

  it("an EDIT header inside a FILE block is content", () => {
    const text = "=== FILE: notes.md ===\n=== EDIT: a.ts ===\n=== END EDIT ===\n=== END FILE ===\n";
    expect(parseBlocks(text)).toEqual([{ path: "notes.md", content: "=== EDIT: a.ts ===\n=== END EDIT ===" }]);
  });
});

describe("editor: files that aren't UTF-8", () => {
  it("a Latin-1 file is refused for EDIT and FILE alike, and nothing is written", async () => {
    const r = await root();
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]); // "café\n" in Latin-1
    await writeFile(join(r, "l1.txt"), latin1);
    const why = "l1.txt isn't UTF-8 text, so it can't be edited here";
    const asEdit = await applyBlocks(r, parseBlocks(`=== FILE: ok.txt ===\nok\n=== END FILE ===\n${edit("l1.txt", ["caf", "x"])}`), ["l1.txt", "ok.txt"]);
    expect(asEdit).toEqual({ written: [], rejected: [{ path: "l1.txt", reason: why }], failed: [] });
    const asFile = await applyBlocks(r, [{ path: "l1.txt", content: "café" }], ["l1.txt"]);
    expect(asFile.rejected).toEqual([{ path: "l1.txt", reason: why }]);
    expect(await readFile(join(r, "l1.txt"))).toEqual(latin1);
    expect(await exists(join(r, "ok.txt"))).toBe(false);
  });

  it("a UTF-8 file with a byte-order mark is still edited", async () => {
    const r = await root();
    await writeFile(join(r, "bom.txt"), "﻿a\nb\n");
    const res = await applyBlocks(r, parseBlocks(edit("bom.txt", ["b", "c"])), ["bom.txt"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "bom.txt"), "utf8")).toBe("﻿a\nc\n");
  });
});

describe("editor: matching", () => {
  it("a SEARCH that matches once exactly but twice ignoring trailing spaces is ambiguous", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "x  \ny\nx\n");
    const res = await applyBlocks(r, parseBlocks(edit("a.txt", ["x", "z"])), ["a.txt"]);
    expect(res.rejected).toEqual([
      { path: "a.txt", reason: "the SEARCH text appears 2 times in a.txt when trailing spaces are ignored; include more surrounding lines", search: "x" },
    ]);
  });

  it("mixed line ends: each replaced line keeps its own, new lines take the file's usual one", async () => {
    const r = await root();
    await writeFile(join(r, "m.txt"), "a\r\nb\nc\r\nd\r\n");
    const res = await applyBlocks(r, parseBlocks(edit("m.txt", ["b\nc", "B\nC\nC2"])), ["m.txt"]);
    expect(res.rejected).toEqual([]);
    expect(await readFile(join(r, "m.txt"), "utf8")).toBe("a\r\nB\nC\r\nC2\r\nd\r\n");
  });

  it("a CRLF file with no final newline: the last line stays unended, and lines before it take CRLF", async () => {
    const r = await root();
    const cases: Array<[string, [string, string], string]> = [
      ["a\r\nb", ["b", "b\nc"], "a\r\nb\r\nc"],
      ["a\r\nb\r\nc", ["b\nc", "b"], "a\r\nb"],
      ["a\r\nb\r\nc", ["c", ""], "a\r\nb"],
      ["a\r\nb\r\nc", ["b", "b\nb2"], "a\r\nb\r\nb2\r\nc"],
    ];
    for (const [before, pair, after] of cases) {
      await writeFile(join(r, "w.txt"), before);
      const res = await applyBlocks(r, parseBlocks(edit("w.txt", pair)), ["w.txt"]);
      expect(res.rejected).toEqual([]);
      expect(await readFile(join(r, "w.txt"), "utf8"), JSON.stringify([before, pair])).toBe(after);
    }
  });

  it("every failing pair in every block is reported; later blocks for a failed path aren't checked", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "one\ntwo\nthree\n");
    await writeFile(join(r, "b.txt"), "b\n");
    const text = edit("a.txt", ["nope", "x"], ["two", "2"], ["two", "again"], ["  three", "3"]) + edit("a.txt", ["one", "1"]) + edit("b.txt", ["gone", "x"]);
    const res = await applyBlocks(r, parseBlocks(text), ["a.txt", "b.txt"]);
    expect(res.written).toEqual([]);
    expect(res.rejected).toEqual([
      { path: "a.txt", reason: "the SEARCH text isn't in a.txt", search: "nope" },
      { path: "a.txt", reason: "the SEARCH text isn't in a.txt", search: "two" },
      { path: "a.txt", reason: "the SEARCH text isn't in a.txt", search: "  three" },
      { path: "a.txt", reason: "not checked: an earlier block for this path failed" },
      { path: "b.txt", reason: "the SEARCH text isn't in b.txt", search: "gone" },
    ]);
  });

  it("a SEARCH made ambiguous by an earlier pair's copy says so", async () => {
    const r = await root();
    await writeFile(join(r, "a.txt"), "a\nb\n");
    const res = await applyBlocks(r, parseBlocks(edit("a.txt", ["a", "b"], ["b", "c"])), ["a.txt"]);
    expect(res.rejected).toEqual([
      { path: "a.txt", reason: "the SEARCH text appears 2 times in a.txt (an earlier pair in this answer made a copy of it); include more surrounding lines", search: "b" },
    ]);
  });
});

describe("editor: writing", () => {
  it("when a temp file can't be written, nothing is written and no temp file is left", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const r = await root();
    await writeFile(join(r, "a.txt"), "old\n");
    await mkdir(join(r, "ro"));
    await chmod(join(r, "ro"), 0o555);
    try {
      const res = await applyBlocks(r, [{ path: "a.txt", content: "new" }, { path: "ro/b.txt", content: "B" }], ["a.txt", "ro/b.txt"]);
      expect(res.written).toEqual([]);
      expect(res.rejected).toEqual([]);
      expect(res.failed).toEqual([{ path: "ro/b.txt", reason: expect.stringMatching(/^write failed: /) }]);
      expect(await readFile(join(r, "a.txt"), "utf8")).toBe("old\n");
      expect(await readdir(r)).toEqual(["a.txt", "ro"]);
    } finally {
      await chmod(join(r, "ro"), 0o755);
    }
  });
});
