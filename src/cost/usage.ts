/** Tokens one call used, by kind. `null` means the tool didn't say, which is not the same as 0. */
export type Usage = { input: number | null; cacheWrite: number | null; cacheRead: number | null; output: number | null };

const plus = (a: number | null, b: number | null): number | null => (a === null ? b : b === null ? a : a + b);

/** Adds two calls' usage. A kind stays null only when neither side said; with nothing on either side there is no usage. */
export function addUsage(a: Usage | undefined, b: Usage | undefined): Usage | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    input: plus(a.input, b.input),
    cacheWrite: plus(a.cacheWrite, b.cacheWrite),
    cacheRead: plus(a.cacheRead, b.cacheRead),
    output: plus(a.output, b.output),
  };
}
