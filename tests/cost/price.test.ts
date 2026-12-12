import { describe, expect, test } from "vitest";
import { costOfCall, priceUsage } from "../../src/cost/price.js";
import { findPrice, PRICES } from "../../src/cost/prices.js";
import type { Usage } from "../../src/cost/usage.js";

const u = (input: number | null, cacheWrite: number | null, cacheRead: number | null, output: number | null): Usage => ({ input, cacheWrite, cacheRead, output });

describe("costOfCall", () => {
  test("tool cost wins and a login role pays no cash", () => {
    expect(costOfCall({ toolCostUsd: 0.5, auth: "login", overrides: {} })).toEqual({ listUsd: 0.5, cashUsd: 0, source: "tool" });
  });
  test("an api_key role pays the tool's cost in cash", () => {
    expect(costOfCall({ toolCostUsd: 0.5, auth: "api_key", overrides: {} }).cashUsd).toBe(0.5);
  });
  test("a local endpoint costs nothing even with no price", () => {
    expect(costOfCall({ endpoint: "http://127.0.0.1:47823/v1", model: "qwen3.8-27b", usage: u(1000, 0, 0, 50), auth: "login", overrides: {} })).toEqual({ listUsd: 0, cashUsd: 0, source: "local" });
  });
  test("a hosted endpoint is priced from the table by the id after the last slash", () => {
    const c = costOfCall({ endpoint: "https://openrouter.ai/api/v1", model: "z-ai/GLM-5.3", usage: u(1_000_000, 0, 0, 0), auth: "login", overrides: {} });
    expect(c).toEqual({ listUsd: 1.4, cashUsd: 1.4, source: "table" });
  });
  test("an unknown hosted model is unpriced, not free", () => {
    expect(costOfCall({ endpoint: "https://x.example/v1", model: "mystery", usage: u(10, 0, 0, 10), auth: "login", overrides: {} })).toEqual({ listUsd: null, cashUsd: null, source: "unpriced" });
  });
  test("a tool call on a login with a known model is listed but costs no cash", () => {
    expect(costOfCall({ model: "claude-sonnet-5-5", usage: u(1_000_000, 0, 0, 1_000_000), auth: "login", overrides: {} })).toEqual({ listUsd: 12, cashUsd: 0, source: "table" });
  });
  test("a usage with every count null is unpriced", () => {
    expect(costOfCall({ model: "glm-5.3", usage: u(null, null, null, null), auth: "api_key", overrides: {} }).source).toBe("unpriced");
  });
});

describe("costOfCall order", () => {
  const own = { "my-model": { input: 2, cacheWrite: 2, cacheRead: 0.2, output: 4 } };
  test("a model named in prices: is priced even on a local endpoint, cash = list", () => {
    const c = costOfCall({ endpoint: "http://127.0.0.1:4000/v1", model: "my-model", usage: u(1_000_000, 0, 0, 0), auth: "login", overrides: own });
    expect(c).toEqual({ listUsd: 2, cashUsd: 2, source: "table" });
  });
  test("a shipped-table model on a local endpoint stays $0", () => {
    expect(costOfCall({ endpoint: "http://localhost:11434/v1", model: "glm-5.3", usage: u(1_000_000, 0, 0, 0), auth: "login", overrides: {} })).toEqual({ listUsd: 0, cashUsd: 0, source: "local" });
  });
  test("a prices: model on a local endpoint with no usage is unpriced, not free", () => {
    expect(costOfCall({ endpoint: "http://127.0.0.1:4000/v1", model: "my-model", auth: "login", overrides: own }).source).toBe("unpriced");
  });
  test("tool cost beats the local rule and the table", () => {
    expect(costOfCall({ toolCostUsd: 0.3, endpoint: "http://127.0.0.1:4000/v1", model: "my-model", usage: u(1, 0, 0, 0), auth: "login", overrides: own })).toEqual({ listUsd: 0.3, cashUsd: 0.3, source: "tool" });
  });
  test("a partly null usage is priced from the counts it has", () => {
    const c = costOfCall({ model: "claude-sonnet-5-5", usage: u(1_000_000, null, null, null), auth: "login", overrides: {} });
    expect(c.source).toBe("table");
    expect(c.listUsd).toBeCloseTo(2);
  });
  test("an api_key call on a table price pays the list price in cash", () => {
    expect(costOfCall({ model: "claude-sonnet-5-5", usage: u(1_000_000, 0, 0, 0), auth: "api_key", overrides: {} })).toEqual({ listUsd: 2, cashUsd: 2, source: "table" });
  });
  test("mixed-case ids find their price", () => {
    expect(costOfCall({ endpoint: "https://openrouter.ai/api/v1", model: "Z-AI/GLM-5.3", usage: u(1_000_000, 0, 0, 0), auth: "login", overrides: {} }).source).toBe("table");
  });
});

describe("prices", () => {
  test("config prices override the table", () => {
    expect(findPrice("glm-5.3", { "glm-5.3": { input: 1, cacheWrite: 1, cacheRead: 0.1, output: 2 } })!.output).toBe(2);
  });
  test("override keys are compared in lower case, whole or by the part after the last slash", () => {
    const o = { "Z-AI/GLM-5.3": { input: 1, cacheWrite: 1, cacheRead: 0.1, output: 7 } };
    expect(findPrice("glm-5.3", o)!.output).toBe(7);
    expect(findPrice("z-ai/glm-5.3", o)!.output).toBe(7);
  });
  test("an unknown id has no price, and null counts are 0", () => {
    expect(findPrice("nope", {})).toBeNull();
    expect(priceUsage(u(null, null, 1_000_000, null), PRICES.models["claude-opus-5-5"])).toBeCloseTo(0.2);
  });
});
