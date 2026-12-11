import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { summaryLines } from "../../src/loop/finish.js";
import type { Status } from "../../src/run/store.js";

let dir: string;
afterEach(() => rm(dir, { recursive: true, force: true }));

const entry = (role: string, step: string, start: number, end: number) =>
  JSON.stringify({
    role, agent: "x", step, exit: 0,
    started: new Date(Date.UTC(2026, 0, 1, 0, 0, start)).toISOString(),
    ended: new Date(Date.UTC(2026, 0, 1, 0, 0, end)).toISOString(),
  });

describe("finish", () => {
  it("finish: helper entries overlapping a build entry don't add to build time", async () => {
    dir = await mkdtemp(join(tmpdir(), "pairloop-finish-"));
    await writeFile(
      join(dir, "log.jsonl"),
      [entry("implementer", "build", 0, 100), entry("helper", "build", 10, 30), entry("helper", "build", 40, 50)].join("\n") + "\n",
    );
    const lines = await summaryLines(dir, { id: "r1", state: "accepted", verdicts: [] } as unknown as Status, null);
    expect(lines.find((l) => l.startsWith("Time:"))).toBe("Time: build 100.0s");
    expect(lines).toContain("Helper calls: 2, 30.0s");
  });
});
