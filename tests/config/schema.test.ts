import { describe, it, expect } from "vitest";
import { configSchema } from "../../src/config/schema.js";

const roles = {
  planner: { agent: "claude-code" },
  implementer: { agent: "claude-code" },
  reviewer: { agent: "claude-code" },
};

describe("schema", () => {
  it("schema: worktree and parallel defaults; parallel.max 0 and 9 refused", () => {
    const a = configSchema.parse({ version: 1, roles });
    expect(a.worktree).toEqual({ default: false, setup: null, link: [], members: {} });
    expect(a.parallel).toEqual({ max: 2 });
    expect(configSchema.parse({ version: 1, roles }).worktree.link).not.toBe(a.worktree.link);
    for (const max of [0, 9]) expect(configSchema.safeParse({ version: 1, roles, parallel: { max } }).success).toBe(false);
    expect(configSchema.safeParse({ version: 1, roles, parallel: { max: 8 } }).success).toBe(true);
  });
});
