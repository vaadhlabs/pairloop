import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// rename fails for one target; everything else is the real file system
const failFor = vi.hoisted(() => ({ name: "" }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    rename: async (from: string, to: string) => {
      if (failFor.name && to.endsWith(failFor.name)) throw Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
      return real.rename(from, to);
    },
  };
});

const { applyBlocks } = await import("../../src/agents/editor.js");

const dirs: string[] = [];
afterEach(async () => {
  failFor.name = "";
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("editor: a rename that fails", () => {
  it("says exactly which files were replaced, leaves the rest as they were and no temp file behind", async () => {
    const r = await mkdtemp(join(tmpdir(), "pairloop-ren-"));
    dirs.push(r);
    for (const f of ["a.txt", "b.txt", "c.txt"]) await writeFile(join(r, f), "old\n");
    failFor.name = "b.txt";
    const res = await applyBlocks(r, ["a.txt", "b.txt", "c.txt"].map((path) => ({ path, content: "new" })), ["a.txt", "b.txt", "c.txt"]);
    expect(res.written).toEqual(["a.txt"]);
    expect(res.rejected).toEqual([]);
    expect(res.failed).toEqual([
      { path: "b.txt", reason: "write failed: EXDEV: cross-device link not permitted" },
      { path: "c.txt", reason: "not written: an earlier file couldn't be replaced" },
    ]);
    expect(await readFile(join(r, "a.txt"), "utf8")).toBe("new\n");
    expect(await readFile(join(r, "b.txt"), "utf8")).toBe("old\n");
    expect(await readFile(join(r, "c.txt"), "utf8")).toBe("old\n");
    expect((await readdir(r)).sort()).toEqual(["a.txt", "b.txt", "c.txt"]);
  });
});
