import { NAME } from "../constants.js";
import { addQueued, headline, listQueued, queueLabel, removeQueued } from "../queue/store.js";
import { workQueue } from "../queue/worker.js";
import type { Workspace } from "../workspace/file.js";
import { workspaceArg } from "../util/shell.js";
import { oneWordProblem } from "./run.js";
import { withInterrupt } from "./common.js";

/** The `--workspace <file>` to repeat in a hint, or nothing for a single repo. */
const wsFlag = (ws?: Workspace) => workspaceArg(ws?.file);

/** `queue add "<prompt>"` or `queue add -f file`: the same checks as a run, then one waiting item. */
export async function queueAddCommand(root: string, prompt: string, opts: { fromFile?: boolean; workspace?: Workspace } = {}): Promise<number> {
  if (!prompt.trim()) {
    console.error(`usage: ${NAME} queue add "<what to build>"   or   ${NAME} queue add -f prompt.md`);
    return 1;
  }
  const problem = opts.fromFile ? null : oneWordProblem(prompt);
  if (problem) {
    console.error(problem);
    return 1;
  }
  const item = await addQueued(opts.workspace ?? root, prompt);
  console.log(`Queued ${item.id}. ${NAME} queue work${wsFlag(opts.workspace)} starts it.`);
  return 0;
}

export async function queueListCommand(root: string, ws?: Workspace): Promise<number> {
  const place = ws ?? root;
  const items = await listQueued(place, { onSkip: (name, why) => console.error(`skipped ${queueLabel(place)}/${name}: ${why}`) });
  if (items.length === 0) {
    console.log("The queue is empty.");
    return 0;
  }
  for (const i of items) console.log(`${i.id}  ${i.state}  ${headline(i.prompt)}${i.run_id ? `  (run ${i.run_id})` : ""}`);
  return 0;
}

export async function queueRemoveCommand(root: string, id: string, ws?: Workspace): Promise<number> {
  const place = ws ?? root;
  if (await removeQueued(place, id)) {
    console.log(`Removed ${id}.`);
    return 0;
  }
  const running = (await listQueued(place)).find((i) => i.id === id);
  if (running) {
    const stop = running.run_id ? `; to stop it, press Ctrl-C in the worker (the run stays resumable as ${running.run_id})` : "";
    console.error(`${id} is running; it leaves the queue when its run ends${stop}`);
  } else {
    console.error(`nothing in the queue is called ${id}; ${NAME} queue list${wsFlag(ws)} shows what is there`);
  }
  return 1;
}

/** Runs the queue until it is empty. Ctrl-C stops starting runs and interrupts the running ones; a second one quits at once. */
export async function queueWorkCommand(root: string, ws?: Workspace): Promise<number> {
  return withInterrupt((signal) => workQueue(root, { signal, log: (m) => console.log(m), ...(ws ? { workspace: ws } : {}) }));
}
