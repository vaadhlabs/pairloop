import type { Config } from "../config/schema.js";
import { isLocalEndpoint } from "../util/local.js";
import { findPrice, type ModelPrice } from "./prices.js";
import type { Usage } from "./usage.js";

/** What a call cost in list price, what it cost in cash, and where the figure came from. */
export type CallCost = { listUsd: number | null; cashUsd: number | null; source: "tool" | "table" | "local" | "unpriced" };

/** Dollars for a usage at a price. A count the tool didn't give is 0. */
export function priceUsage(u: Usage, p: ModelPrice): number {
  return ((u.input ?? 0) * p.input + (u.cacheWrite ?? 0) * p.cacheWrite + (u.cacheRead ?? 0) * p.cacheRead + (u.output ?? 0) * p.output) / 1_000_000;
}

export function costOfCall(a: {
  usage?: Usage;
  toolCostUsd?: number | null;
  model?: string;
  endpoint?: string;
  auth: "login" | "api_key";
  overrides: Record<string, ModelPrice>;
}): CallCost {
  let listUsd: number | null = null;
  let source: CallCost["source"] = "unpriced";
  if (typeof a.toolCostUsd === "number") {
    listUsd = a.toolCostUsd;
    source = "tool";
  } else if (a.endpoint && isLocalEndpoint(a.endpoint)) {
    listUsd = 0;
    source = "local";
  } else {
    const price = a.model ? findPrice(a.model, a.overrides) : null;
    const u = a.usage;
    if (price && u && (u.input !== null || u.cacheWrite !== null || u.cacheRead !== null || u.output !== null)) {
      listUsd = priceUsage(u, price);
      source = "table";
    }
  }
  const cashUsd = listUsd === null ? null : a.endpoint || a.auth === "api_key" ? listUsd : 0;
  return { listUsd, cashUsd, source };
}

/** The config's `prices` (snake_case) as the camelCase prices `findPrice` reads. */
export function pricesFromConfig(p: Config["prices"]): Record<string, ModelPrice> {
  return Object.fromEntries(
    Object.entries(p).map(([k, v]) => [k, { input: v.input, cacheWrite: v.cache_write, cacheRead: v.cache_read, output: v.output }]),
  );
}
