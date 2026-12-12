import type { AgentResult } from "../agents/types.js";
import type { Config, RoleConfig } from "../config/schema.js";
import type { LogEntry } from "../run/store.js";
import { costOfCall, pricesFromConfig } from "./price.js";

/**
 * The cost fields of a log entry for one call: its model and tokens when known, the list-price equivalent, the cash it
 * took, and where the figure came from. Nothing the tool didn't report is written as a null count or a made-up model.
 */
export function costFields(
  res: Pick<AgentResult, "usage" | "costUsd" | "model">,
  rc: Pick<RoleConfig, "auth" | "endpoint" | "model">,
  prices: Config["prices"],
): Pick<LogEntry, "model" | "tokens" | "cost_usd" | "cash_usd" | "priced"> {
  const model = res.model ?? rc.model;
  const c = costOfCall({
    ...(res.usage ? { usage: res.usage } : {}),
    toolCostUsd: res.costUsd ?? null,
    ...(model ? { model } : {}),
    ...(rc.endpoint ? { endpoint: rc.endpoint } : {}),
    auth: rc.auth,
    overrides: pricesFromConfig(prices),
  });
  const u = res.usage;
  return {
    ...(model ? { model } : {}),
    ...(u ? { tokens: { input: u.input, cache_write: u.cacheWrite, cache_read: u.cacheRead, output: u.output } } : {}),
    cost_usd: c.listUsd,
    cash_usd: c.cashUsd,
    priced: c.source,
  };
}
