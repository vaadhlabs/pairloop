/** `1800000` → `1800`, `100` → `0.1`: a duration in milliseconds as seconds, the way a person reads it. */
export function seconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}

/**
 * A duration as every progress line and end line writes it: `0.7s` and `12.3s` under a minute, then `6m12s`, and
 * `1h02m03s` from an hour.
 */
export function took(ms: number): string {
  if (ms < 59_950) return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}h${String(m).padStart(2, "0")}m${ss}s` : `${m}m${ss}s`;
}
