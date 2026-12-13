/** How one provider's OpenAI-style API differs from the common shape, chosen by the endpoint's host. */
export type Quirks = {
  /** Fields of a streamed `delta` that carry the model's reasoning: never part of the answer, but counted as written. */
  reasoningFields: string[];
  /** The provider sends usage only in the final chunk. */
  usageInFinalChunkOnly: boolean;
  /** Extra request fields the provider needs before it reports usage or cost. */
  usageRequest?: Record<string, unknown>;
};

const DEFAULT: Quirks = { reasoningFields: ["reasoning_content", "reasoning"], usageInFinalChunkOnly: false };

const BY_HOST: Record<string, Partial<Quirks>> = {
  "openrouter.ai": { usageRequest: { usage: { include: true } } },
  "api.deepseek.com": { reasoningFields: ["reasoning_content"] },
};

/** The quirks for an endpoint address; an address that isn't a URL, or a host with no entry, gets the defaults. */
export function quirksFor(endpoint: string): Quirks {
  let host = "";
  try {
    host = new URL(endpoint).hostname.toLowerCase();
  } catch {
    // not a URL: treated as any other server
  }
  const own = Object.hasOwn(BY_HOST, host) ? BY_HOST[host] : undefined;
  return { ...DEFAULT, reasoningFields: [...DEFAULT.reasoningFields], ...own };
}
