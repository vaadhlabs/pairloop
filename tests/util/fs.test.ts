import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeAtomic } from "../../src/util/fs.js";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "pairloop-fs-"));
});
afterEach(() => rm(dir, { recursive: true, force: true }));

describe("writeAtomic", () => {
  it("writes the text and leaves no temporary file", async () => {
    await writeAtomic(join(dir, "a.txt"), "one");
    await writeAtomic(join(dir, "a.txt"), "two");
    expect(await readFile(join(dir, "a.txt"), "utf8")).toBe("two");
    expect(await readdir(dir)).toEqual(["a.txt"]);
  });

  it("removes the temporary file when the rename fails", async () => {
    await mkdir(join(dir, "target", "inner"), { recursive: true });
    await writeFile(join(dir, "target", "inner", "f"), "x");
    await expect(writeAtomic(join(dir, "target"), "text")).rejects.toThrow();
    expect(await readdir(dir)).toEqual(["target"]);
  });

  it("removes nothing and throws when the folder is missing", async () => {
    await expect(writeAtomic(join(dir, "no", "such", "a.txt"), "x")).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });
});
