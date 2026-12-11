import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Some filesystems (FAT, some network shares, some container mounts) refuse hard links.
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    link: vi.fn(async () => {
      throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    }),
  };
});

const { acquireLock, LockError } = await import("../../src/run/store.js");

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});

describe("lock without hard links", () => {
  it("lock: falls back to an exclusive create when link() is refused", async () => {
    const root = await mkdtemp(join(tmpdir(), "pairloop-lock-"));
    dirs.push(root);
    const release = await acquireLock(root, "r1");
    expect(JSON.parse(await readFile(join(root, ".pairloop", "lock"), "utf8"))).toEqual({ pid: process.pid, runId: "r1" });
    await expect(acquireLock(root, "r2")).rejects.toBeInstanceOf(LockError);
    await release();
    const again = await acquireLock(root, "r3");
    await again();
  });
});
