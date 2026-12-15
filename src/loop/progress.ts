import type { Agent, AgentTask } from "../agents/types.js";
import { took } from "../util/time.js";

/** How long an endpoint may send nothing before the line says it is still reading the prompt. */
export const WAITING_MS = 30_000;
/** How often a plain (non-TTY) progress line goes out. */
export const PLAIN_EVERY_MS = 60_000;
/** How often the TTY line is redrawn. */
const REDRAW_MS = 1_000;

/**
 * Where a running step's progress goes. `tty`: one line redrawn in place on that stream and cleared when the step
 * ends. Otherwise a plain line every minute through `line` (CI, pipes, the queue worker's log, MCP).
 */
export type ProgressSink = { tty: { write(s: string): unknown; columns?: number } } | { line: (m: string) => void };

/** Each live progress line's hook: runs a write with the line cleared first and drawn again after. */
const live = new Set<(write: () => void) => void>();

/**
 * Writes a line to stderr without tearing a live progress line on the terminal: every live line is cleared first
 * and drawn again after. Anything that prints straight to stderr while a step may be running goes through here.
 */
export function stderrLine(m: string): void {
  let write = () => console.error(m);
  for (const around of live) {
    const inner = write;
    write = () => around(inner);
  }
  write();
}

const count = (n: number, approx: boolean) => `${n.toLocaleString("en-US")} ${approx ? "~tokens" : "tokens"}`;

type Current = {
  step: string;
  /** What this call is beyond the step's plain first try (a re-ask); said after the step's name. */
  note: string | undefined;
  who: string;
  /** The agent reports tokens (an endpoint); a command agent shows its name and the time only. */
  counts: boolean;
  started: number;
  tokens: number;
  approx: boolean;
  /** When the first token arrived; the rate is measured from here, so reading the prompt doesn't count. */
  firstAt: number | null;
  /** What a streaming tool last said it is doing, e.g. "reading lib/table.ts". */
  activity: string | null;
  timer: ReturnType<typeof setInterval>;
};

/**
 * The live progress of the agent step that is running: one line with the agent, the time so far and, for an
 * endpoint, the tokens it has written and how fast. The loop wraps its agents with `wrap`, so every agent step
 * reports here and nothing in the agents themselves prints.
 */
export class Progress {
  private cur: Current | null = null;
  private shown = false;
  /** Runs `write` with the live line out of the way; registered for stderrLine while a step runs on a TTY. */
  private readonly around = (write: () => void): void => {
    const redraw = this.shown;
    this.clear();
    write();
    if (redraw) this.draw();
  };

  constructor(
    private sink: ProgressSink,
    private log: (m: string) => void,
    private now: () => number = Date.now,
  ) {}

  /** The progress line as it reads now; null when no step is running. */
  line(): string | null {
    const c = this.cur;
    if (!c) return null;
    const elapsed = this.now() - c.started;
    const parts = [`[${c.step}] ${c.note ? `${c.note} · ` : ""}${c.who}`, took(elapsed)];
    if (c.counts) {
      if (c.tokens === 0) {
        if (elapsed >= WAITING_MS) parts.push("waiting for the model to start answering (reading the prompt)");
      } else {
        parts.push(count(c.tokens, c.approx));
        const writing = (this.now() - (c.firstAt ?? c.started)) / 1000;
        if (writing > 0) parts.push(`${(c.tokens / writing).toFixed(1)}/s`);
      }
    }
    if (c.activity) parts.push(c.activity);
    return parts.join(" · ");
  }

  start(step: string, who: string, counts: boolean, note?: string): void {
    this.stop();
    const tty = "tty" in this.sink;
    const timer = setInterval(() => (tty ? this.draw() : this.plain()), tty ? REDRAW_MS : PLAIN_EVERY_MS);
    timer.unref?.();
    this.cur = { step, note, who, counts, started: this.now(), tokens: 0, approx: false, firstAt: null, activity: null, timer };
    if (tty) {
      live.add(this.around);
      this.draw();
    }
  }

  /** What the agent says it is doing now; shown after the time until it says something else. */
  activity(what: string): void {
    if (this.cur) this.cur.activity = what;
  }

  /** The tokens written so far in this step. */
  tokens(n: number, approx: boolean): void {
    const c = this.cur;
    if (!c) return;
    if (n > 0 && c.firstAt === null) c.firstAt = this.now();
    c.tokens = n;
    c.approx = approx;
  }

  /** Ends the step: the live line goes, and the totals line is logged. */
  end(ok: boolean): void {
    const c = this.cur;
    if (!c) return;
    const time = took(this.now() - c.started);
    this.stop();
    const totals = c.counts && c.tokens > 0 ? ` · ${count(c.tokens, c.approx)}` : "";
    this.log(`[${c.step}] ${c.note ? `${c.note}, ` : ""}${ok ? "done in" : "ended after"} ${time}${totals}`);
  }

  /** Logs a line without tearing the live line: it is cleared first and drawn again under the new line. */
  say(m: string): void {
    this.around(() => this.log(m));
  }

  /**
   * An agent whose steps report here. `step` names the step that is running when the agent is called. The
   * agent's own name and `writesOutput` are kept, so logs and steps see the agent they configured.
   */
  wrap(agent: Agent, step: () => string): Agent {
    const counts = agent.countsTokens === true;
    const who = agent.label ?? agent.name;
    const wrapped: Agent = {
      name: agent.name,
      ...(agent.label !== undefined ? { label: agent.label } : {}),
      ...(counts ? { countsTokens: true as const } : {}),
      run: async (task: AgentTask) => {
        this.start(step(), counts ? (task.model ?? who) : who, counts, task.progressNote);
        let ok = false;
        try {
          const res = await agent.run({ ...task, onTokens: (n, approx) => this.tokens(n, approx), onActivity: (what) => this.activity(what) });
          ok = res.ok;
          return res;
        } finally {
          this.end(ok);
        }
      },
    };
    if (agent.writesOutput) wrapped.writesOutput = (mode) => agent.writesOutput!(mode);
    // a step asks the agent itself whether it can chain sessions
    if (agent.sessions) wrapped.sessions = agent.sessions;
    if (agent.canDisableTools) wrapped.canDisableTools = true;
    return wrapped;
  }

  private stop(): void {
    if (!this.cur) return;
    clearInterval(this.cur.timer);
    live.delete(this.around);
    this.clear();
    this.cur = null;
  }

  private draw(): void {
    if (!("tty" in this.sink)) return;
    const text = this.line();
    if (text === null) return;
    // a line wider than the terminal wraps, and a carriage return then only clears its last part
    const width = this.sink.tty.columns;
    const fitted = width && text.length >= width ? `${text.slice(0, Math.max(0, width - 2))}…` : text;
    this.sink.tty.write(`\r\x1b[2K${fitted}`);
    this.shown = true;
  }

  private clear(): void {
    if (!this.shown || !("tty" in this.sink)) return;
    this.sink.tty.write("\r\x1b[2K");
    this.shown = false;
  }

  private plain(): void {
    if ("tty" in this.sink) return;
    const text = this.line();
    if (text !== null) this.sink.line(text);
  }
}
