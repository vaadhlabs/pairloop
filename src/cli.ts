#!/usr/bin/env node
import { Argument, Command, InvalidArgumentError, Option } from "commander";
import { benchCommand } from "./commands/bench.js";
import { doctorCommand } from "./commands/doctor.js";
import { helperCommand } from "./commands/helper.js";
import { guard, resolveRoot, UserError } from "./commands/common.js";
import { EDITORS, installCommand } from "./commands/install.js";
import { mcpCommand } from "./commands/mcp.js";
import { modelsCommand } from "./commands/models.js";
import { initCommand, initWorkspaceCommand } from "./commands/init.js";
import { workspaceNewCommand, workspaceShowCommand } from "./commands/workspace.js";
import { findWorkspace, readWorkspace, type Workspace } from "./workspace/file.js";
import { restoreCommand } from "./commands/restore.js";
import { applyCommand } from "./commands/apply.js";
import { discardCommand } from "./commands/discard.js";
import { resumeCommand } from "./commands/resume.js";
import { promptFrom, runCommand } from "./commands/run.js";
import { queueAddCommand, queueListCommand, queueRemoveCommand, queueWorkCommand } from "./commands/queue.js";
import { statusCommand } from "./commands/status.js";
import { RECENT, runsCommand } from "./commands/runs.js";
import { uiCommand } from "./commands/ui.js";
import { NAME } from "./constants.js";
import { VERSION } from "./version.js";


const program = new Command();
program.name(NAME).version(VERSION).showHelpAfterError();
program.option("--workspace <file>", "work across the repos listed in a .code-workspace file (every command but bench, install, mcp and workspace new takes it)");
program.option("--here", "a run: work in your own tree for this run, even when worktree.default is true");
program.option("--allow-failing-tests", "a run: carry on when the tests can't run before any change (a missing program or package); they then don't hold the run back");

/** --allow-failing-tests, given before or after the prompt, or on `run`. */
const allowFailing = (own?: boolean): boolean => own === true || program.opts<{ allowFailingTests?: boolean }>().allowFailingTests === true;

/**
 * Where a run works, from --here, --worktree and --no-worktree: false is in place, true a worktree, undefined the
 * config's worktree.default. --here is the program's option, so it works before or after the prompt.
 */
function worktreeChoice(worktree?: boolean): boolean | undefined {
  const here = program.opts<{ here?: boolean }>().here === true;
  if (here && worktree === true) throw new UserError("--here and --worktree pick opposite places; use one");
  return here ? false : worktree;
}

/** The `--workspace` file, parsed once here and handed to the commands that take it. */
const workspaceFlag = () => program.opts<{ workspace?: string }>().workspace;

/**
 * Runs a command against the repository root and turns its result into the exit code.
 * A command that doesn't take `--workspace` yet passes its name, so the flag is refused rather than ignored.
 */
const exec = (fn: (root: string) => Promise<number | void>, cmd?: string) =>
  guard(async () => {
    if (cmd !== undefined && workspaceFlag() !== undefined) throw new UserError(`--workspace isn't supported by ${cmd} yet`);
    return (await fn(await resolveRoot())) ?? 0;
  }).then((code) => {
    process.exitCode = code;
  });

/** The workspace a command works in: `--workspace`, or the only `.code-workspace` file here when this folder isn't in a git repo. */
async function chosenWorkspace(): Promise<Workspace | undefined> {
  const named = workspaceFlag();
  if (named !== undefined) return readWorkspace(named);
  const found = await findWorkspace(process.cwd());
  if (found === null) return undefined;
  const ws = await readWorkspace(found);
  // said on stderr, so a script reading stdout gets the same text either way
  console.error(`using workspace ${ws.file} (the only .code-workspace file here)`);
  return ws;
}

/** exec for the commands that work in a workspace too: `root` is then the workspace's folder. */
const execWs = (fn: (root: string, ws?: Workspace) => Promise<number>) =>
  guard(async () => {
    const ws = await chosenWorkspace();
    return fn(ws ? ws.folder : await resolveRoot(), ws);
  }).then((code) => {
    process.exitCode = code;
  });

program
  .argument("[prompt...]", "what to build")
  .action((words: string[]) => {
    // commander's own help command is shadowed by [prompt...]; "help" and no words never start a run.
    if (words.length === 0 || words[0] === "help") {
      const sub = words[0] === "help" ? program.commands.find((c) => c.name() === words[1]) : undefined;
      (sub ?? program).outputHelp();
      process.exitCode = 0;
      return;
    }
    return execWs(async (root, ws) => {
      const worktree = worktreeChoice();
      return runCommand(root, await promptFrom(words), {
        ...(worktree !== undefined ? { worktree } : {}),
        ...(allowFailing() ? { allowFailingTests: true } : {}),
        ...(ws ? { workspace: ws } : {}),
      });
    });
  });

program
  .command("run")
  .description("run the loop on a prompt, or on the text of a file")
  .argument("[prompt...]", "what to build")
  .option("-f, --file <path>", "read the prompt from a file")
  .option("--worktree", "work in a worktree of your current tree and hand back a patch, so you can keep editing")
  .option("--here", "work in your own tree for this run, even when worktree.default is true")
  .option("--no-worktree", "the same as --here")
  .option("--allow-failing-tests", "carry on when the tests can't run before any change (a missing program or package); they then don't hold the run back")
  .action((words: string[], opts: { file?: string; worktree?: boolean; allowFailingTests?: boolean }) =>
    execWs(async (root, ws) => {
      const worktree = worktreeChoice(opts.worktree);
      return runCommand(root, await promptFrom(words, opts.file), {
        fromFile: Boolean(opts.file),
        ...(worktree !== undefined ? { worktree } : {}),
        ...(allowFailing(opts.allowFailingTests) ? { allowFailingTests: true } : {}),
        ...(ws ? { workspace: ws } : {}),
      });
    }),
  );

program
  .command("init")
  .description("detect tools and write a starter config, rules and git excludes")
  .option("--endpoint <url>", "a local model server to use, e.g. http://127.0.0.1:47823/v1 (found on any port without it)")
  .option("--profile <name-or-url>", "start from a team setup: a shipped profile (claude-only, cursor-and-claude, api-keys, local-editor), a file, or an https URL")
  .action((o: { endpoint?: string; profile?: string }) => {
    const file = workspaceFlag();
    const opts = { ...(o.endpoint !== undefined ? { endpoint: o.endpoint } : {}), ...(o.profile !== undefined ? { profile: o.profile } : {}) };
    if (file === undefined) return exec((root) => initCommand(root, opts));
    return guard(async () => {
      await initWorkspaceCommand(await readWorkspace(file), opts);
      return 0;
    }).then((code) => {
      process.exitCode = code;
    });
  });

program
  .command("bench")
  .description("run every task in a folder under each config and report which setup earns its cost")
  .argument("<tasks-dir>", "a folder of task folders, each with a task.yaml")
  .option("--config <file...>", "a config to test (repeat the option for more)")
  .option("--solo <file...>", "a config whose implementer runs alone on each task, as a baseline (repeat the option for more)")
  .option("--export-diffs <dir>", "write each task's passing diffs there under shuffled letters, with key.json naming the arms, for a blind read")
  .option("--repeat <n>", "runs per config and task (default 1)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("not a positive whole number");
    return n;
  }, 1)
  .action((dir: string, opts: { config?: string[]; solo?: string[]; repeat: number; exportDiffs?: string }) => exec((root) => benchCommand(root, dir, { config: opts.config ?? [], solo: opts.solo ?? [], repeat: opts.repeat, ...(opts.exportDiffs ? { exportDiffs: opts.exportDiffs } : {}) }), "bench"));

program
  .command("doctor")
  .description("check each role's program, endpoint and key variable; in a workspace, each member repo too")
  .option("--speed", "time endpoints that aren't on this machine too (each costs one short answer)")
  .action((o: { speed?: boolean }) => execWs((root, ws) => doctorCommand(root, ws, o.speed ? { speed: true } : {})));

program
  .command("models")
  .description("list the models each role's tool or endpoint offers, marking the one in the config with *")
  .argument("[role]", "planner, implementer, reviewer or escalation; every role when left out")
  .option("--refresh", "ask the tools and endpoints again instead of using the list saved in the last 24 hours")
  .action((role: string | undefined, o: { refresh?: boolean }) =>
    execWs((root, ws) => modelsCommand(root, role, { ...(o.refresh ? { refresh: true } : {}), ...(ws ? { workspace: ws } : {}) })),
  );

program
  .command("status")
  .description("show the latest run or a named one")
  .argument("[run]")
  .action((run?: string) => execWs((root, ws) => statusCommand(root, run, ws)));

program
  .command("runs")
  .description("list the latest runs, newest first: id, state, age, worktree or not, and the prompt")
  .option("--all", `every run, not just the last ${RECENT}`)
  .action((o: { all?: boolean }) => execWs((root, ws) => runsCommand(root, o.all ? { all: true } : {}, ws)));

program
  .command("resume")
  .description("continue a stopped run from its last completed step")
  .argument("[run]")
  .action((run?: string) => execWs((root, ws) => resumeCommand(root, run, ws)));

program
  .command("restore")
  .description("put a run's snapshot back in the working tree")
  .argument("<run>")
  .argument("<round>", "round number, or a snapshot label such as start or before-restore")
  .action((run: string, round: string) => execWs((root, ws) => restoreCommand(root, run, round, ws)));

program
  .command("apply")
  .description("put a finished worktree run's changes into your working tree, then remove the worktree")
  .argument("<run>")
  .option("--only <member>", "a workspace run: apply just this member's patch and leave the rest")
  .action((run: string, o: { only?: string }) => execWs((root, ws) => applyCommand(root, run, { ...(ws ? { workspace: ws } : {}), ...(o.only !== undefined ? { only: o.only } : {}) })));

program
  .command("discard")
  .description("drop a worktree run: remove its worktree and snapshots, keep the run folder")
  .argument("<run>")
  .action((run: string) => execWs((root, ws) => discardCommand(root, run, ws ? { workspace: ws } : {})));

const queue = program.command("queue").description("line up prompts and run them as worktree runs, up to parallel.max at once");

queue
  .command("add")
  .description("add a prompt, or the text of a file, to the queue")
  .argument("[prompt...]", "what to build")
  .option("-f, --file <path>", "read the prompt from a file")
  .action((words: string[], opts: { file?: string }) =>
    execWs(async (root, ws) => queueAddCommand(root, await promptFrom(words, opts.file), { fromFile: Boolean(opts.file), ...(ws ? { workspace: ws } : {}) })),
  );

queue.command("list").description("show waiting and running items, oldest first").action(() => execWs(queueListCommand));

queue
  .command("remove")
  .description("take a waiting item out of the queue")
  .argument("<id>")
  .action((id: string) => execWs((root, ws) => queueRemoveCommand(root, id, ws)));

queue
  .command("work")
  .description("start queued prompts as worktree runs until the queue is empty")
  .action(() => execWs(queueWorkCommand));

program
  .command("install")
  .description(`write a starter so an editor can call ${NAME}`)
  .addArgument(new Argument("<editor>").choices(EDITORS))
  .action((editor: string) => exec((root) => installCommand(root, editor), "install"));

program
  .command("mcp")
  .description("serve pairloop as an MCP server on stdio")
  // starts anywhere: each tool call checks for a repository itself, so a client opened outside one still connects
  .action(() =>
    guard(async () => {
      if (workspaceFlag() !== undefined) throw new UserError("--workspace isn't supported by mcp yet");
      return mcpCommand(process.cwd());
    }).then((code) => {
      process.exitCode = code;
    }),
  );

program
  .command("helper", { hidden: true })
  .description("internal: serve the helper tools (helper_search, helper_read) over stdio; started by pairloop for an agent step")
  .requiredOption("--run-dir <dir>", "the run folder holding helper.json")
  .action((opts: { runDir: string }) =>
    guard(() => helperCommand(opts.runDir)).then((code) => {
      process.exitCode = code;
    }),
  );

program
  .command("ui")
  .description("open the settings page in your browser")
  .option("--port <n>", "port to listen on (default: a free one)", (v) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n < 0 || n > 65535) throw new InvalidArgumentError("not a port number");
    return n;
  })
  .option("--no-open", "print the address without opening a browser")
  .action((opts: { port?: number; open: boolean }) => execWs((root, ws) => uiCommand(root, opts, ws)));

const workspace = program.command("workspace").description("work across several repos listed in a .code-workspace file");

workspace
  .command("new")
  .description("write <name>.code-workspace here for the given repo folders, with a starter config and rules; an editor can open it later")
  .argument("<name>")
  .argument("<repo...>", "folders that are the top level of a git repository")
  .action((name: string, repos: string[]) =>
    guard(async () => {
      if (workspaceFlag() !== undefined) throw new UserError("--workspace isn't supported by workspace new");
      await workspaceNewCommand(process.cwd(), name, repos);
      return 0;
    }).then((code) => {
      process.exitCode = code;
    }),
  );

workspace
  .command("show")
  .description("list a workspace's member repos, their branch and whether they are clean")
  .argument("[file]", "a .code-workspace file (default: --workspace, or the only one in this folder)")
  .action((file?: string) =>
    guard(async () => {
      await workspaceShowCommand(process.cwd(), file ?? workspaceFlag());
      return 0;
    }).then((code) => {
      process.exitCode = code;
    }),
  );

/**
 * --here, --worktree and --no-worktree only choose where a run works. On any other command they are refused rather
 * than ignored: the two worktree flags are taken there (hidden) only so the refusal can say so.
 */
const leaves = (c: Command): Command[] => (c.commands.length ? c.commands.flatMap(leaves) : [c]);
for (const c of leaves(program)) {
  if (c.name() === "run") continue;
  c.addOption(new Option("--worktree").hideHelp()).addOption(new Option("--no-worktree").hideHelp());
}
program.hook("preAction", (_program, action) => {
  if (action === program || action.name() === "run") return;
  if (program.opts<{ here?: boolean }>().here === true || action.opts<{ worktree?: boolean }>().worktree !== undefined) {
    throw new UserError("--here only applies to runs");
  }
  if (allowFailing()) throw new UserError("--allow-failing-tests only applies to new runs");
});

program.parseAsync(process.argv).catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
