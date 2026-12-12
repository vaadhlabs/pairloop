import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Readable, Writable } from "node:stream";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import { resolve } from "node:path";
import { z } from "zod";
import { oneWordProblem } from "../commands/run.js";
import { statusText } from "../commands/status.js";
import { NAME } from "../constants.js";
import { refuseOldDir } from "../commands/common.js";
import { resumeLoop, runLoop, type LoopOptions, type LoopResult } from "../loop/orchestrator.js";
import { repoTopLevel } from "../git/git.js";
import { latestRun, latestRunIn } from "../run/store.js";
import { findWorkspace, readWorkspace, type Workspace } from "../workspace/file.js";
import { VERSION } from "../version.js";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };
type ToolExtra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const reply = (text: string, isError = false): ToolResult => ({
  content: [{ type: "text", text }],
  ...(isError ? { isError: true } : {}),
});

const NOT_A_REPO = "not in a git repository — open a project folder";

const WORKSPACE = z
  .string()
  .optional()
  .describe("a .code-workspace file (relative to the folder the server started in): work across the repos it lists");

/**
 * Where a call works: the workspace named (or, outside a git repo, the only .code-workspace file there), else the
 * repository the server started in. A string is the refusal. `picked` is the line every result of a call starts
 * with when the workspace was found rather than named, so the caller can see which one it got.
 */
async function place(root: string, file: string | undefined): Promise<{ top: string; ws?: Workspace; picked?: string } | string> {
  try {
    const top = file === undefined ? await repoTopLevel(root) : null;
    if (top) {
      await refuseOldDir(top);
      return { top };
    }
    const found = file === undefined ? await findWorkspace(root) : resolve(root, file);
    if (found === null) return NOT_A_REPO;
    const ws = await readWorkspace(found);
    return { top: ws.folder, ws, ...(file === undefined ? { picked: `using workspace ${ws.file} (the only .code-workspace file here)` } : {}) };
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Starts the MCP server. `root` is the folder the client started it in; each call works on the repository that
 * folder is in, so the server starts anywhere and a call outside a repository is refused, not the whole server.
 * Stdout belongs to the protocol while it runs, so the loop's log goes out as logging notifications and is also
 * returned in the tool result; nothing here prints. Resolves when the transport closes.
 */
export async function startMcpServer(opts: { root: string; transport?: Transport; stdin?: Readable; stdout?: Writable }): Promise<void> {
  const { root } = opts;
  const server = new McpServer({ name: NAME, version: VERSION }, { capabilities: { logging: {} } });
  const active = new Set<AbortController>();

  /**
   * Runs a loop call; progress lines go to the client as they arrive. Clients time a request out after 60 s by
   * default and cancel it, so when the client asked for progress each line also goes out as a progress
   * notification, which a client with reset-timeout-on-progress counts as the run being alive.
   */
  async function drive(
    top: string,
    extra: ToolExtra,
    start: (o: LoopOptions) => Promise<LoopResult>,
    picked?: string,
  ): Promise<ToolResult> {
    const { signal } = extra;
    const progressToken = extra._meta?.progressToken;
    const ac = new AbortController();
    active.add(ac);
    const onAbort = () => ac.abort();
    if (signal.aborted) ac.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    const lines: string[] = [];
    const lead = picked ? [picked] : [];
    let sending: Promise<unknown> = Promise.resolve();
    let sent = 0;
    // a live progress line goes out like a log line but stays out of the result, which keeps what happened
    const notify = (m: string) => {
      const progress = ++sent;
      sending = sending
        .then(() => server.server.sendLoggingMessage({ level: "info", logger: NAME, data: m }))
        .catch(() => {})
        .then(() =>
          progressToken === undefined
            ? undefined
            : extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, message: m } }),
        )
        .catch(() => {});
    };
    const log = (m: string) => {
      lines.push(m);
      notify(m);
    };
    try {
      // the same file list the CLI prints, before the run's next step
      const result = await start({ signal: ac.signal, log, progress: { line: notify }, filesChanged: true });
      await sending;
      const text = [...lead, ...lines, `exit code: ${result.exitCode}`, `run: ${result.runId}`];
      return reply(text.join("\n"), result.exitCode === 1);
    } catch (err) {
      await sending;
      return reply([...lead, err instanceof Error ? err.message : String(err)].join("\n"), true);
    } finally {
      signal.removeEventListener("abort", onAbort);
      active.delete(ac);
    }
  }

  server.registerTool(
    "pairloop_run",
    {
      description: "Run the plan, build, test, review and fix loop on a prompt in the current repository, or across a workspace's repos. Can take many minutes.",
      inputSchema: {
        prompt: z.string().describe("what to build"),
        worktree: z
          .boolean()
          .optional()
          .describe("work in a worktree of the current tree and hand back a patch, leaving the user's files alone; left out: the config's worktree.default"),
        allow_failing_tests: z
          .boolean()
          .optional()
          .describe("carry on when the tests can't run before any change (a missing program, package or test script); the reviewer is told what failed, and the tests don't hold the run back. Left out: such a run stops before any agent works. Tests that run and fail never stop a run"),
        workspace: WORKSPACE,
      },
    },
    async ({ prompt, worktree, allow_failing_tests, workspace }, extra) => {
      if (!prompt.trim()) return reply(`a prompt is needed: ${NAME} "<what to build>"`, true);
      const problem = oneWordProblem(prompt);
      if (problem) return reply(problem, true);
      const at = await place(root, workspace);
      if (typeof at === "string") return reply(at, true);
      const { top, ws, picked } = at;
      return drive(top, extra, (o) => runLoop(top, prompt, { ...o, ...(worktree !== undefined ? { worktree } : {}), ...(allow_failing_tests ? { allowFailingTests: true } : {}), ...(ws ? { workspace: ws } : {}) }), picked);
    },
  );

  server.registerTool(
    "pairloop_status",
    {
      description: "Show the latest run, or a named one.",
      inputSchema: { run: z.string().optional().describe("run id; the latest run if left out"), workspace: WORKSPACE },
    },
    async ({ run, workspace }) => {
      const at = await place(root, workspace);
      if (typeof at === "string") return reply(at, true);
      try {
        const { ok, text } = await statusText(at.top, run, at.ws);
        return reply([...(at.picked ? [at.picked] : []), text].join("\n"), !ok);
      } catch (err) {
        return reply([...(at.picked ? [at.picked] : []), err instanceof Error ? err.message : String(err)].join("\n"), true);
      }
    },
  );

  server.registerTool(
    "pairloop_resume",
    {
      description: "Continue a stopped run from its last completed step. Can take many minutes.",
      inputSchema: { run: z.string().optional().describe("run id; the latest run if left out"), workspace: WORKSPACE },
    },
    async ({ run, workspace }, extra) => {
      const at = await place(root, workspace);
      if (typeof at === "string") return reply(at, true);
      const { top, ws, picked } = at;
      const id = run ?? (await (ws ? latestRunIn(ws.stateDir) : latestRun(top)).catch(() => null));
      if (!id) return reply([...(picked ? [picked] : []), "no runs to resume; start one with pairloop_run"].join("\n"), true);
      return drive(top, extra, (o) => resumeLoop(top, id, { ...o, ...(ws ? { workspace: ws } : {}) }), picked);
    },
  );

  const closed = new Promise<void>((resolve) => {
    server.server.onclose = () => {
      for (const ac of active) ac.abort();
      resolve();
    };
  });
  const stdin = opts.stdin ?? process.stdin;
  const transport = opts.transport ?? new StdioServerTransport(stdin, opts.stdout ?? process.stdout);
  await server.connect(transport);
  // an in-memory test transport stays open for the caller; stdio is awaited by the command
  if (!opts.transport) {
    // the stdio transport never notices the client going away; end of input means stop the run and close
    const gone = () => {
      for (const ac of active) ac.abort();
      void transport.close();
    };
    stdin.once("end", gone);
    stdin.once("close", gone);
    await closed;
  }
}
