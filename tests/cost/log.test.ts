import { describe, expect, test } from "vitest";
import type { RoleConfig } from "../../src/config/schema.js";
import { costFields } from "../../src/cost/log.js";
import type { Usage } from "../../src/cost/usage.js";

const u = (input: number | null, cacheWrite: number | null, cacheRead: number | null, output: number | null): Usage => ({ input, cacheWrite, cacheRead, output });

describe("costFields", () => {
  test("records tokens, list and cash for an api_key claude call", () => {
    expect(costFields({ costUsd: 0.3, usage: u(10, 0, 100, 5), model: undefined }, { agent: "claude-code", auth: "api_key", api_key_env: "K" } as RoleConfig, {}))
      .toEqual({ tokens: { input: 10, cache_write: 0, cache_read: 100, output: 5 }, cost_usd: 0.3, cash_usd: 0.3, priced: "tool" });
  });
  test("a tool that reports nothing is logged as unpriced", () => {
    expect(costFields({ costUsd: undefined, usage: undefined }, { agent: "cursor-agent", auth: "login" } as RoleConfig, {}))
      .toEqual({ cost_usd: null, cash_usd: null, priced: "unpriced" });
  });
  test("a login call is listed but costs no cash", () => {
    const f = costFields({ usage: u(1_000_000, 0, 0, 0), model: "claude-sonnet-5-5" }, { agent: "claude-code", auth: "login" } as RoleConfig, {});
    expect(f).toMatchObject({ model: "claude-sonnet-5-5", cost_usd: 2, cash_usd: 0, priced: "table" });
  });
  test("an endpoint role is cash, a local one is free", () => {
    const hosted = costFields({ usage: u(1_000_000, 0, 0, 0), model: "glm-5.3" }, { endpoint: "https://x.example/v1", auth: "login" } as RoleConfig, {});
    expect(hosted).toMatchObject({ cost_usd: 1.4, cash_usd: 1.4, priced: "table" });
    const local = costFields({ usage: u(1_000_000, 0, 0, 0), model: "glm-5.3" }, { endpoint: "http://localhost:11434/v1", auth: "login" } as RoleConfig, {});
    expect(local).toMatchObject({ cost_usd: 0, cash_usd: 0, priced: "local" });
  });
  test("a prices override in the config changes the logged cost", () => {
    const rc = { endpoint: "https://x.example/v1", auth: "login" } as RoleConfig;
    const res = { usage: u(1_000_000, 0, 0, 1_000_000), model: "glm-5.3" };
    const base = costFields(res, rc, {});
    const over = costFields(res, rc, { "glm-5.3": { input: 10, cache_write: 10, cache_read: 10, output: 20 } });
    expect(base.cost_usd).toBeCloseTo(1.4 + 4.4, 8);
    expect(over.cost_usd).toBeCloseTo(30, 8);
    expect(over.cash_usd).toBeCloseTo(30, 8);
  });
});
