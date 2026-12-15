import { relative, isAbsolute } from "node:path";

/**
 * cursor-agent's `--output-format stream-json`, checked on a machine (2026.12.14-b001b4d, Dec 14): one JSON object a
 * line. `system`/init, `user`, `thinking` (delta and completed), `tool_call` (started and completed, the call under a
 * key such as `readToolCall`, `editToolCall`, `shellToolCall`, `grepToolCall` or `globToolCall`, with its `args`),
 * `assistant` text, and last a `result` object shaped like the single reply `--output-format json` prints. A
 * completed tool call carries the whole result (a read's file text, an edit's new content), so a long session
 * streams far more than the answer.
 */
export type StreamLine = { keep: boolean; activity?: string };

const MAX_SHOWN = 60;

/** A path as the progress line shows it: relative to the run's tree when it is inside it. */
function shownPath(p: unknown, cwd: string): string {
  if (typeof p !== "string" || !p) return "a file";
  if (!isAbsolute(p)) return p;
  const r = relative(cwd, p);
  return r && !r.startsWith("..") && !isAbsolute(r) ? r : p;
}

/**
 * The first words of a shell command, for the progress line: values after `=` and long words (tokens, keys) are
 * left out, so a command that carries a secret doesn't print it.
 */
export function shownCommand(cmd: unknown): string {
  if (typeof cmd !== "string" || !cmd.trim()) return "a command";
  const words = cmd.trim().split(/\s+/).slice(0, 4).map((w) => (w.includes("=") ? `${w.slice(0, w.indexOf("=") + 1)}…` : w.length > 32 ? "…" : w));
  const s = words.join(" ");
  return s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN - 1)}…` : s;
}

const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 39)}…` : s);

/** What one started tool call is doing, in a few words. */
function toolActivity(call: Record<string, unknown>, cwd: string): string | undefined {
  const key = Object.keys(call).find((k) => k.endsWith("ToolCall"));
  if (!key) return undefined;
  const v = call[key];
  const args = v && typeof v === "object" ? ((v as Record<string, unknown>).args as Record<string, unknown> | undefined) ?? {} : {};
  switch (key) {
    case "readToolCall":
      return `reading ${shownPath(args.path, cwd)}`;
    case "editToolCall":
      return `editing ${shownPath(args.path, cwd)}`;
    case "deleteToolCall":
      return `deleting ${shownPath(args.path, cwd)}`;
    case "shellToolCall":
      return `running ${shownCommand(args.command)}`;
    case "grepToolCall":
      return typeof args.pattern === "string" ? `searching for ${clip(args.pattern)}` : "searching";
    case "globToolCall":
      return typeof args.globPattern === "string" ? `listing ${clip(args.globPattern)}` : "listing files";
    default:
      return `using ${key.replace(/ToolCall$/, "")}`;
  }
}

/**
 * Reads one stdout line of cursor-agent's stream: what it says the agent is doing, and whether the line is kept for
 * the parsers. Only the `result` object and anything that isn't a JSON object (an error the tool printed as text)
 * are kept, so the kept output parses exactly as the single JSON reply did.
 */
export function cursorStreamLine(line: string, cwd: string): StreamLine {
  const t = line.trim();
  if (!t) return { keep: false };
  let v: unknown;
  try {
    v = JSON.parse(t);
  } catch {
    return { keep: true };
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) return { keep: true };
  const o = v as Record<string, unknown>;
  switch (o.type) {
    case "result":
      return { keep: true };
    case "thinking":
      return { keep: false, activity: "thinking" };
    case "assistant":
      return { keep: false, activity: "writing its answer" };
    case "tool_call": {
      if (o.subtype !== "started" || !o.tool_call || typeof o.tool_call !== "object") return { keep: false };
      const what = toolActivity(o.tool_call as Record<string, unknown>, cwd);
      return what ? { keep: false, activity: what } : { keep: false };
    }
    default:
      return { keep: typeof o.type !== "string" };
  }
}
