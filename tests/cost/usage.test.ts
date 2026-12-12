import { expect, test } from "vitest";
import { addUsage } from "../../src/cost/usage.js";

test("addUsage keeps null only where both sides are null", () => {
  expect(addUsage({ input: 10, cacheWrite: null, cacheRead: 5, output: null }, { input: 1, cacheWrite: null, cacheRead: null, output: 2 }))
    .toEqual({ input: 11, cacheWrite: null, cacheRead: 5, output: 2 });
  expect(addUsage(undefined, undefined)).toBeUndefined();
});

test("addUsage with one side missing returns the other as it is", () => {
  const u = { input: 1, cacheWrite: null, cacheRead: null, output: 2 };
  expect(addUsage(u, undefined)).toEqual(u);
  expect(addUsage(undefined, u)).toEqual(u);
});
