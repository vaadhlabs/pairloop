/** US dollars per million tokens. */
export type ModelPrice = { input: number; cacheWrite: number; cacheRead: number; output: number };

/**
 * The shipped list prices, dated. Cache write is 1.25x input, Anthropic's five-minute rate. A model not here is
 * unpriced until the config's `prices:` names it.
 */
export const PRICES: { date: string; models: Record<string, ModelPrice> } = {
  date: "2026-12-12",
  models: {
    "claude-opus-5-5": { input: 4, cacheWrite: 5, cacheRead: 0.2, output: 20 },
    "claude-sonnet-5-5": { input: 2, cacheWrite: 2.5, cacheRead: 0.1, output: 10 },
    "glm-5.3": { input: 1.4, cacheWrite: 1.4, cacheRead: 0.26, output: 4.4 },
  },
};

/** The price for a model id: the full id first, then the part after the last "/". Overrides win over the table. */
export function findPrice(model: string, overrides: Record<string, ModelPrice>): ModelPrice | null {
  const full = model.toLowerCase();
  const tail = full.slice(full.lastIndexOf("/") + 1);
  for (const id of [full, tail]) {
    const hit = Object.hasOwn(overrides, id) ? overrides[id] : Object.hasOwn(PRICES.models, id) ? PRICES.models[id] : undefined;
    if (hit) return hit;
  }
  return null;
}
