import { describe, expect, it } from "vitest";
import { failureCause } from "../../src/steps/output.js";
import type { AgentResult } from "../../src/agents/types.js";

const res = (o: Partial<AgentResult>): AgentResult => ({ ok: false, exitCode: 1, timedOut: false, stdout: "", stderr: "", durationMs: 0, ...o });

describe("failureCause", () => {
  it("keeps a stderr line that only appears inside the error, and drops one that repeats a whole line of it", () => {
    expect(failureCause(res({ error: "exited with code 1", stderr: "1\nreal reason\n" }))).toBe("exited with code 1\n1\nreal reason");
    expect(failureCause(res({ error: "rate limited", stderr: "rate limited\nretry later" }))).toBe("rate limited\nretry later");
  });
});
