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

const tailOf = (id: string): string => id.slice(id.lastIndexOf("/") + 1);

/** Keys in lower case, each also under the part after its last "/"; a full key beats another key's tail. */
function lowered(table: Record<string, ModelPrice>): Map<string, ModelPrice> {
  const m = new Map<string, ModelPrice>();
  for (const [k, v] of Object.entries(table)) m.set(k.toLowerCase(), v);
  for (const [k, v] of Object.entries(table)) {
    const t = tailOf(k.toLowerCase());
    if (!m.has(t)) m.set(t, v);
  }
  return m;
}

/** The price for a model id, compared in lower case on both sides: the full id first, then the part after the last "/". Overrides win over the table; with `shipped` false only the overrides are read. */
export function findPrice(model: string, overrides: Record<string, ModelPrice>, shipped = true): ModelPrice | null {
  const full = model.toLowerCase();
  const own = lowered(overrides);
  const table = shipped ? lowered(PRICES.models) : new Map<string, ModelPrice>();
  for (const id of [full, tailOf(full)]) {
    const hit = own.get(id) ?? table.get(id);
    if (hit) return hit;
  }
  return null;
}
