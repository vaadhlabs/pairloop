/** `1800000` → `1800`, `100` → `0.1`: a duration in milliseconds as seconds, the way a person reads it. */
export function seconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}
