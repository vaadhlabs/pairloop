/**
 * A plan's usage limit, as a tool says it when a call fails: the run pauses there instead of ending in error, and
 * `resume` (or the queue, once the limit resets) carries on from the same step.
 *
 * Nobody has recorded a real usage-limit message from either tool yet, so every pattern below is a guess from what
 * people report the tools print. When you see a real one, add it to tests/agents/limit.test.ts and change the comment
 * on the pattern it matched to say so.
 */
export type UsageLimit = { message: string; resetsAt?: string };

// Not seen on a real limit yet. "Claude AI usage limit reached|<epoch>" is the shape older claude versions are reported
// to print; the others are reported wordings of the subscription limit and the extra-usage cap.
const CLAUDE = /usage limit reached|limit reached\b|hit your (usage )?limit|out of extra usage/i;

// Not seen on a real limit yet. Reported cursor wordings for a plan's included usage and the fast-request pool.
const CURSOR = /usage limit|hit your (usage )?limit|out of (fast )?requests|quota (exceeded|reached)/i;

// A 429 or an overloaded API is a busy server, not a plan that ran out: the call can simply be tried again. A context,
// turn or budget limit belongs to the call, and waiting for a reset would not help ("Context limit reached").
// Not seen on a real limit yet either; it is here so such an error that happens to say "limit reached" never pauses.
// It is tested on the line that matched only: retry noise about a 429 earlier in stderr doesn't hide a real limit.
const NOT_A_LIMIT = /\b429\b|\brate[ _-]?limit|overloaded|\bcontext\b|max(imum)?[ _-]?turns|\bbudget\b/i;

// Not seen on a real limit yet. claude is reported to end its message with `|<unix seconds>`.
const EPOCH = /\|(\d{10})\b/;

// Not seen on a real limit yet. "resets 3pm", "resets at 6:30 pm", "Resets at 17:15": a clock time, local.
const CLOCK = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i;

export function parseClaudeLimit(text: string, now: Date): UsageLimit | null {
  return parseLimit(text, now, CLAUDE);
}

export function parseCursorLimit(text: string, now: Date): UsageLimit | null {
  return parseLimit(text, now, CURSOR);
}

function parseLimit(text: string, now: Date, pattern: RegExp): UsageLimit | null {
  if (!text) return null;
  const line = text.split(/\r?\n/).find((l) => pattern.test(l) && !NOT_A_LIMIT.test(l));
  if (line === undefined) return null;
  const message = line.replace(EPOCH, "").trim().slice(0, 300);
  const resetsAt = resetTime(text, now);
  return resetsAt ? { message, resetsAt } : { message };
}

/** When the limit resets, as an ISO time: from a `|<unix seconds>` suffix, else a clock time's next occurrence after `now`. */
function resetTime(text: string, now: Date): string | undefined {
  const epoch = EPOCH.exec(text);
  if (epoch) return new Date(Number(epoch[1]) * 1000).toISOString();
  const m = CLOCK.exec(text);
  // a bare number ("resets 5") could be anything; a clock time has minutes or am/pm
  if (!m || (m[2] === undefined && m[3] === undefined)) return undefined;
  let hour = Number(m[1]);
  const minute = m[2] === undefined ? 0 : Number(m[2]);
  const half = m[3]?.toLowerCase();
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return undefined;
  if (half === "pm" && hour < 12) hour += 12;
  if (half === "am" && hour === 12) hour = 0;
  const at = new Date(now);
  at.setHours(hour, minute, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at.toISOString();
}
