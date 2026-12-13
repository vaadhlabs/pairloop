import { describe, expect, it } from "vitest";
import { quirksFor } from "../../src/agents/quirks.js";
import { retryAfter } from "../../src/agents/endpoint.js";

describe("quirksFor", () => {
  it("an unknown host, a local one and a non-URL get the defaults", () => {
    for (const e of ["https://api.example.com/v1", "http://127.0.0.1:1234/v1", "not a url"]) {
      expect(quirksFor(e)).toEqual({ reasoningFields: ["reasoning_content", "reasoning"], usageInFinalChunkOnly: false });
    }
  });

  it("openrouter.ai asks for usage in the request", () => {
    expect(quirksFor("https://openrouter.ai/api/v1").usageRequest).toEqual({ usage: { include: true } });
    expect(quirksFor("https://user:pw@OpenRouter.ai/api/v1").usageRequest).toEqual({ usage: { include: true } });
  });

  it("a host that only ends in a known name is not that provider", () => {
    expect(quirksFor("https://openrouter.ai.evil.example/v1").usageRequest).toBeUndefined();
    expect(quirksFor("https://api.deepseek.com.evil.example/v1").reasoningFields).toEqual(["reasoning_content", "reasoning"]);
  });

  it("api.deepseek.com names only reasoning_content", () => {
    expect(quirksFor("https://api.deepseek.com/v1").reasoningFields).toEqual(["reasoning_content"]);
  });

  it("a caller changing one result never changes the next", () => {
    quirksFor("http://x/v1").reasoningFields.push("junk");
    expect(quirksFor("http://x/v1").reasoningFields).toEqual(["reasoning_content", "reasoning"]);
  });
});

describe("retryAfter", () => {
  it("reads seconds and HTTP dates, and nothing else", () => {
    expect(retryAfter("3")).toBe(3000);
    expect(retryAfter("0.5")).toBe(500);
    expect(retryAfter("Sat, 12 Dec 2026 10:00:10 GMT", Date.parse("2026-12-12T10:00:00Z"))).toBe(10_000);
    expect(retryAfter("Sat, 12 Dec 2026 09:00:00 GMT", Date.parse("2026-12-12T10:00:00Z"))).toBe(0);
    expect(retryAfter(undefined)).toBeNull();
    expect(retryAfter("soon")).toBeNull();
  });
});
