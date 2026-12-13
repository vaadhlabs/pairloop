import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { chat, fileList, scrub } from "../agents/endpoint.js";
import { readMemberFiles, readVisibleFiles } from "../agents/visible.js";
import { NAME } from "../constants.js";
import { splitUserinfo } from "../detect/detect.js";
import { costFields } from "../cost/log.js";
import { addDaySpend, stateDirOfRun } from "../cost/limits.js";
import { appendLog, type LogEntry } from "../run/store.js";
import { VERSION } from "../version.js";

/** Shortest secret that is hidden inside a successful answer. */
const MIN_ANSWER_SECRET = 8;
const HELPER_FILE = "helper.json";
/** How long one helper model call may take. */
const TIMEOUT_MS = 120_000;

const HelperConfig = z.object({
  root: z.string().min(1),
  /** a workspace run's members: only files visible in one of them are read, by paths that start with its name */
  members: z.array(z.object({ name: z.string().min(1), tree: z.string().min(1) })).min(1).optional(),
  endpoint: z.string().min(1),
  model: z.string().min(1),
  api: z.enum(["openai", "anthropic"]).optional(),
  api_key_env: z.string().nullable().optional(),
  auth: z.enum(["login", "api_key"]).default("login"),
  /** the price table overrides of the run's config (`prices`), as written there */
  prices: z.record(z.string(), z.object({ input: z.number(), cache_write: z.number(), cache_read: z.number(), output: z.number() })).default(() => ({})),
  /** the folder whose spend/ day ledger the calls count against; left out by an older pairloop, then the run folder's state folder */
  spend_dir: z.string().min(1).optional(),
  /** the loop step the calls are logged under */
  step: z.enum(["plan", "build", "fix", "escalate", "review"]).default("build"),
});
export type HelperConfig = z.infer<typeof HelperConfig>;

type Cost = Pick<LogEntry, "model" | "tokens" | "cost_usd" | "cash_usd" | "priced">;
type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
const reply = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

const SYSTEM =
  "You help a coding agent by reading project files for it. Answer from the text you are given; if the text doesn't " +
  "answer the question, say so instead of guessing. Be short and specific, and name files and lines where it helps.";

/** Reads `<runDir>/helper.json`; throws a one-line problem when the run folder or the file is unusable. */
export async function readHelperConfig(runDir: string): Promise<HelperConfig> {
  const dir = await stat(runDir).catch(() => null);
  if (!dir?.isDirectory()) throw new Error(`run folder not found: ${runDir}`);
  let raw: string;
  try {
    raw = await readFile(join(runDir, HELPER_FILE), "utf8");
  } catch {
    throw new Error(`${HELPER_FILE} not found in ${runDir}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`${HELPER_FILE} in ${runDir} is not valid JSON`);
  }
  const parsed = HelperConfig.safeParse(json);
  if (!parsed.success) {
    const i = parsed.error.issues[0]!;
    throw new Error(`${HELPER_FILE} in ${runDir}: ${i.path.join(".") || "(root)"} ${i.message}`);
  }
  return parsed.data;
}

/**
 * Serves `helper_search` and `helper_read` for a run, answering with the helper model. Only files git shows
 * (tracked, or untracked and not ignored) are ever opened, under the endpoint editor's size limits; in a workspace
 * run, only such files inside a member. Stdout
 * belongs to the protocol; nothing here prints. Resolves when the transport closes.
 */
export async function startHelperServer(opts: {
  runDir: string;
  transport?: Transport;
  stdin?: Readable;
  stdout?: Writable;
}): Promise<void> {
  const { runDir } = opts;
  const cfg = await readHelperConfig(runDir);
  const server = new McpServer({ name: `${NAME}-helper`, version: VERSION });

  async function log(started: Date, ok: boolean, note: string, cost: Cost = {}): Promise<void> {
    // the call has happened: it counts toward the day's cap, and the next agent call's check sees it (it can't be stopped mid-call)
    const state = cfg.spend_dir ?? stateDirOfRun(runDir);
    let lost = "";
    if (state && typeof cost.cash_usd === "number" && cost.cash_usd > 0) {
      await addDaySpend(state, cost.cash_usd).catch((e: Error) => {
        // stdout belongs to the protocol: the run's log and stderr are where this can be said
        lost = `could not add this call to today's spend: ${e.message}`;
        process.stderr.write(`${NAME}-helper: ${lost}\n`);
      });
    }
    await appendLog(runDir, {
      role: "helper",
      agent: cfg.model,
      step: cfg.step,
      started: started.toISOString(),
      ended: new Date().toISOString(),
      exit: ok ? 0 : 1,
      ...cost,
      note: lost ? `${note}; ${lost}` : note,
    }).catch(() => {});
  }

  /** Sends the model one request. The key is read from its variable on every call; answers and errors are scrubbed of it. */
  async function ask(user: string): Promise<{ ok: true; text: string; cost: Cost } | { ok: false; error: string; cost?: Cost }> {
    let key = "";
    if (cfg.api_key_env) {
      key = process.env[cfg.api_key_env] ?? "";
      if (!key) return { ok: false, error: `environment variable ${cfg.api_key_env} is not set` };
    }
    const r = await chat(cfg, key, cfg.model, SYSTEM, user, { timeoutMs: TIMEOUT_MS });
    const { secrets, fragments } = splitUserinfo(cfg.endpoint);
    // tokens are spent whether or not the reply is usable, so every outcome that has usage is logged with its cost
    const cost = costFields({ ...(r.usage ? { usage: r.usage } : {}), model: cfg.model }, { endpoint: cfg.endpoint, auth: cfg.auth, model: cfg.model }, cfg.prices);
    if (!r.ok) return { ok: false, error: scrub(r.error, [key, ...secrets], fragments), ...(r.usage ? { cost } : {}) };
    if (!r.text.trim()) return { ok: false, error: "empty reply from the helper model", ...(r.usage ? { cost } : {}) };
    // Local endpoints use dummy keys such as "ollama"; hiding those would garble ordinary answers.
    const long = (x: string) => (x.length >= MIN_ANSWER_SECRET ? x : "");
    return { ok: true, text: scrub(r.text, [long(key), ...secrets.map(long)], fragments.filter((f) => f.length >= MIN_ANSWER_SECRET)), cost };
  }

  /** The files section of a prompt and the notes for paths that weren't shown. */
  async function files(paths: string[], used: number): Promise<{ section: string; shown: number; notes: string[] }> {
    const r = cfg.members ? await readMemberFiles(cfg.members, paths, used) : await readVisibleFiles(cfg.root, paths, used);
    const parts: string[] = [];
    const notes: string[] = [];
    for (const it of r.items) {
      if (it.text !== undefined) parts.push(it.slot);
      else notes.push(`${it.path}: ${it.isNew ? "does not exist" : it.reason ?? "not shown"}`);
    }
    return { section: parts.join("\n\n"), shown: parts.length, notes };
  }

  const withNotes = (text: string, notes: string[]) =>
    notes.length ? `${text}\n\nnot shown:\n${notes.map((n) => `- ${n}`).join("\n")}` : text;

  const failed = async (started: Date, tool: string, error: string, cost?: Cost) => {
    await log(started, false, `${tool}: ${error}`, cost);
    return reply(error, true);
  };

  server.registerTool(
    "helper_search",
    {
      description:
        "Ask the helper model a question about the project. Pass paths to have it read those files; without paths it sees only the list of project files.",
      inputSchema: {
        question: z.string().describe("what to find out"),
        paths: z.array(z.string()).optional().describe("project files to read first"),
      },
    },
    async ({ question, paths }) => {
      const started = new Date();
      if (!question.trim()) return failed(started, "helper_search", "a question is needed");
      try {
        let prompt = `Question: ${question}`;
        let notes: string[] = [];
        if (paths?.length) {
          const f = await files(paths, prompt.length + 40);
          notes = f.notes;
          if (f.shown) prompt += `\n\n---\nFiles:\n\n${f.section}\n`;
          else return failed(started, "helper_search", withNotes("none of the paths could be shown", notes));
        } else prompt += await fileList(cfg.root, cfg.members);
        const r = await ask(prompt);
        if (!r.ok) return failed(started, "helper_search", r.error, r.cost);
        await log(started, true, `helper_search: ${paths?.length ?? 0} paths`, r.cost);
        return reply(withNotes(r.text, notes));
      } catch (e) {
        return failed(started, "helper_search", e instanceof Error ? e.message : String(e));
      }
    },
  );

  server.registerTool(
    "helper_read",
    {
      description: "Get a short summary of each of these project files from the helper model. Paths that can't be shown are listed with the reason.",
      inputSchema: { paths: z.array(z.string()).min(1).describe("project files to summarise") },
    },
    async ({ paths }) => {
      const started = new Date();
      try {
        const intro = "Summarise each file below in a few lines: what it is for and its main parts. Put each summary under a heading with the file's path.";
        const f = await files(paths, intro.length + 40);
        if (!f.shown) return failed(started, "helper_read", withNotes("none of the paths could be shown", f.notes));
        const r = await ask(`${intro}\n\n---\nFiles:\n\n${f.section}\n`);
        if (!r.ok) return failed(started, "helper_read", r.error, r.cost);
        await log(started, true, `helper_read: ${f.shown} of ${paths.length} paths`, r.cost);
        return reply(withNotes(r.text, f.notes));
      } catch (e) {
        return failed(started, "helper_read", e instanceof Error ? e.message : String(e));
      }
    },
  );

  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => resolve();
  });
  const stdin = opts.stdin ?? process.stdin;
  const transport = opts.transport ?? new StdioServerTransport(stdin, opts.stdout ?? process.stdout);
  await server.connect(transport);
  // an in-memory test transport stays open for the caller; stdio is awaited by the command
  if (!opts.transport) {
    // the stdio transport never notices the client going away; end of input means close
    const gone = () => void transport.close();
    stdin.once("end", gone);
    stdin.once("close", gone);
    await closed;
  }
}
