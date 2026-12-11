import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeAgent } from "../../src/agents/fake.js";
import type { AgentTask } from "../../src/agents/types.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
async function task(over: Partial<AgentTask> = {}): Promise<AgentTask> {
  const d = await mkdtemp(join(tmpdir(), "pairloop-fake-"));
  dirs.push(d);
  return { role: "implementer", mode: "edit", cwd: d, runDir: d, promptFile: join(d, "p"), systemText: "", timeoutMs: 1000, ...over };
}

describe("fake", () => {
  it("writes files and output in order", async () => {
    const a = new FakeAgent([
      { write: { "a.txt": "one", "sub/b.txt": "two" }, output: "first" },
      { output: "second", exitCode: 0 },
    ]);
    expect(a.name).toBe("fake");
    const t = await task();
    t.outputFile = join(t.runDir, "out.md");
    const r1 = await a.run(t);
    expect(r1).toMatchObject({ ok: true, output: "first" });
    expect(await readFile(join(t.cwd, "a.txt"), "utf8")).toBe("one");
    expect(await readFile(join(t.cwd, "sub/b.txt"), "utf8")).toBe("two");
    const r2 = await a.run(t);
    expect(r2.output).toBe("second");
    expect(await readFile(t.outputFile, "utf8")).toBe("second");
  });

  it("fails when the script is exhausted", async () => {
    const r = await new FakeAgent([]).run(await task());
    expect(r).toMatchObject({ ok: false, error: "fake agent script exhausted" });
  });

  it("non-zero exit is a failure", async () => {
    const r = await new FakeAgent([{ exitCode: 4 }]).run(await task());
    expect(r).toMatchObject({ ok: false, exitCode: 4, error: "exited with code 4" });
  });

  it("honours abort during delay", async () => {
    const ac = new AbortController();
    const t = await task({ signal: ac.signal });
    setTimeout(() => ac.abort(), 100);
    const t0 = Date.now();
    const r = await new FakeAgent([{ delayMs: 20_000, write: { "x.txt": "no" } }]).run(t);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(r).toMatchObject({ ok: false, error: "aborted" });
  });
});
