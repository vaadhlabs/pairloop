import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Agent, AgentResult, AgentTask } from "../../src/agents/types.js";
import { Progress, stderrLine } from "../../src/loop/progress.js";
import { took } from "../../src/util/time.js";

const result = (ok = true): AgentResult => ({ ok, exitCode: 0, timedOut: false, stdout: "", stderr: "", durationMs: 0 });
const task = (): AgentTask => ({ role: "implementer", mode: "edit", cwd: "/x", runDir: "/x", promptFile: "/x/p.md", systemText: "", timeoutMs: 1000 });

/** An agent that writes `tokens` over the time given, reporting as it goes, then answers. */
function streaming(steps: Array<{ afterMs: number; tokens: number; approx?: boolean }>, opts: { counts?: boolean; ok?: boolean } = {}): Agent {
  return {
    name: opts.counts === false ? "claude-code" : "endpoint",
    ...(opts.counts === false ? {} : { label: "qwen3.8-27b", countsTokens: true as const }),
    async run(t) {
      for (const s of steps) {
        await vi.advanceTimersByTimeAsync(s.afterMs);
        t.onTokens?.(s.tokens, s.approx ?? false);
      }
      return result(opts.ok ?? true);
    },
  };
}

describe("progress reporter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes every duration one way: seconds with a tenth under a minute, then minutes and seconds", () => {
    expect(took(0)).toBe("0.0s");
    expect(took(700)).toBe("0.7s");
    expect(took(12_340)).toBe("12.3s");
    expect(took(41_000)).toBe("41.0s");
    expect(took(59_940)).toBe("59.9s");
    // never "60.0s": the minute takes over where the tenth would round up to it
    expect(took(59_960)).toBe("1m00s");
    expect(took(372_000)).toBe("6m12s");
    expect(took(423_000)).toBe("7m03s");
    expect(took(3_723_000)).toBe("1h02m03s");
  });

  it("on a TTY redraws one line in place and clears it before the totals line", async () => {
    const writes: string[] = [];
    const logged: string[] = [];
    const p = new Progress({ tty: { write: (s) => writes.push(s), columns: 200 } }, (m) => logged.push(m));
    const agent = p.wrap(streaming([{ afterMs: 10_000, tokens: 50 }, { afterMs: 361_000, tokens: 3_455 }, { afterMs: 52_000, tokens: 3_612 }]), () => "build");
    await agent.run(task());
    const drawn = writes.filter((w) => w.length > "\r\x1b[2K".length);
    expect(drawn.every((w) => w.startsWith("\r\x1b[2K") && !w.includes("\n"))).toBe(true);
    // 6m12s in: 3,455 tokens written over the 362 s since the first one came
    expect(drawn).toContain("\r\x1b[2K[build] qwen3.8-27b · 6m12s · 3,455 tokens · 9.5/s");
    expect(writes.at(-1)).toBe("\r\x1b[2K");
    expect(logged).toEqual(["[build] done in 7m03s · 3,612 tokens"]);
  });

  it("not on a TTY says the same facts in a plain line every minute, with no carriage returns", async () => {
    const lines: string[] = [];
    const logged: string[] = [];
    const p = new Progress({ line: (m) => lines.push(m) }, (m) => logged.push(m));
    const agent = p.wrap(streaming([{ afterMs: 10_000, tokens: 100, approx: true }, { afterMs: 115_000, tokens: 900, approx: true }]), () => "fix");
    await agent.run(task());
    expect(lines).toEqual(["[fix] qwen3.8-27b · 1m00s · 100 ~tokens · 2.0/s", "[fix] qwen3.8-27b · 2m00s · 100 ~tokens · 0.9/s"]);
    expect(lines.join("")).not.toMatch(/[\r\x1b]/);
    expect(logged).toEqual(["[fix] done in 2m05s · 900 ~tokens"]);
  });

  it("a streaming tool's latest activity follows the time in the live line", async () => {
    const lines: string[] = [];
    const p = new Progress({ line: (m) => lines.push(m) }, () => {});
    const agent = p.wrap({
      name: "cursor-agent",
      async run(t) {
        t.onActivity?.("reading lib/table.ts");
        await vi.advanceTimersByTimeAsync(60_000);
        t.onActivity?.("running aws ce get-cost-and-usage");
        await vi.advanceTimersByTimeAsync(60_000);
        return result();
      },
    }, () => "escalate");
    await agent.run(task());
    expect(lines).toEqual(["[escalate] cursor-agent · 1m00s · reading lib/table.ts", "[escalate] cursor-agent · 2m00s · running aws ce get-cost-and-usage"]);
  });

  it("a call that re-asks says so after the step's name, in the live line and in its ending line", async () => {
    const lines: string[] = [];
    const logged: string[] = [];
    const p = new Progress({ line: (m) => lines.push(m) }, (m) => logged.push(m));
    const agent = p.wrap(streaming([{ afterMs: 61_000, tokens: 0 }], { counts: false }), () => "review");
    await agent.run({ ...task(), progressNote: "re-asked for findings in the right format" });
    expect(lines).toEqual(["[review] re-asked for findings in the right format · claude-code · 1m00s"]);
    expect(logged).toEqual(["[review] re-asked for findings in the right format, done in 1m01s"]);
  });

  it("says the model is reading the prompt once an endpoint has sent nothing for 30 s", async () => {
    const writes: string[] = [];
    const p = new Progress({ tty: { write: (s) => writes.push(s) } }, () => {});
    const agent = p.wrap(streaming([{ afterMs: 45_000, tokens: 20 }]), () => "plan");
    await agent.run(task());
    expect(writes).toContain("\r\x1b[2K[plan] qwen3.8-27b · 29.0s");
    expect(writes).toContain("\r\x1b[2K[plan] qwen3.8-27b · 30.0s · waiting for the model to start answering (reading the prompt)");
  });

  it("shows a command agent's name and time only", async () => {
    const lines: string[] = [];
    const logged: string[] = [];
    const p = new Progress({ line: (m) => lines.push(m) }, (m) => logged.push(m));
    const agent = p.wrap(streaming([{ afterMs: 61_000, tokens: 0 }], { counts: false }), () => "plan");
    await agent.run({ ...task(), model: "opus" });
    expect(lines).toEqual(["[plan] claude-code · 1m00s"]);
    expect(logged).toEqual(["[plan] done in 1m01s"]);
  });

  it("says a failed step ended rather than finished", async () => {
    const logged: string[] = [];
    const p = new Progress({ line: () => {} }, (m) => logged.push(m));
    await p.wrap(streaming([{ afterMs: 3_000, tokens: 10 }], { ok: false }), () => "build").run(task());
    expect(logged).toEqual(["[build] ended after 3.0s · 10 tokens"]);
  });

  it("logs a line in the middle of a step without tearing the live line", async () => {
    const writes: string[] = [];
    const p = new Progress({ tty: { write: (s) => writes.push(s) } }, (m) => writes.push(`LOG ${m}\n`));
    p.start("review", "claude-code", false);
    writes.length = 0;
    p.say("warning: something");
    expect(writes).toEqual(["\r\x1b[2K", "LOG warning: something\n", "\r\x1b[2K[review] claude-code · 0.0s"]);
    p.end(true);
  });

  it("a line written straight to stderr during a step clears the live line first and redraws it after; once the step ends it is left alone", () => {
    const writes: string[] = [];
    const err = vi.spyOn(console, "error").mockImplementation((m) => writes.push(`ERR ${String(m)}\n`));
    const p = new Progress({ tty: { write: (s) => writes.push(s) } }, () => {});
    p.start("build", "claude-code", false);
    writes.length = 0;
    stderrLine("pairloop: warning: x");
    expect(writes).toEqual(["\r\x1b[2K", "ERR pairloop: warning: x\n", "\r\x1b[2K[build] claude-code · 0.0s"]);
    p.end(true);
    writes.length = 0;
    stderrLine("after");
    expect(writes).toEqual(["ERR after\n"]);
    err.mockRestore();
  });

  it("keeps a long line inside the terminal's width", () => {
    const writes: string[] = [];
    const p = new Progress({ tty: { write: (s) => writes.push(s), columns: 20 } }, () => {});
    p.start("build", "a-very-long-model-name-indeed", true);
    expect(writes.at(-1)).toBe("\r\x1b[2K[build] a-very-lon…");
    p.end(true);
  });
});
