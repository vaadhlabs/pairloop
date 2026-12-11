/** `1800000` → `1800`, `100` → `0.1`: a duration in milliseconds as seconds, the way a person reads it. */
export function seconds(ms: number): string {
  return String(Number((ms / 1000).toFixed(3)));
}

/** How long a step took, short: `0.7s` under ten seconds, `12s` under a minute, then `2m05s`. */
export function took(ms: number): string {
  if (ms < 9_950) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 59_500) return `${Math.round(ms / 1000)}s`;
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}h${String(m).padStart(2, "0")}m${ss}s` : `${m}m${ss}s`;
}
