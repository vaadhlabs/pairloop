import { NAME } from "../constants.js";
import { resumeLoop } from "../loop/orchestrator.js";
import { latestRun, latestRunIn } from "../run/store.js";
import type { Workspace } from "../workspace/file.js";
import { consoleProgress, guard, runLogPath, withInterrupt } from "./common.js";
import { finish } from "./run.js";

export async function resumeCommand(root: string, runId?: string, ws?: Workspace): Promise<number> {
  const latest = () => (ws ? latestRunIn(ws.stateDir) : latestRun(root));
  return guard(async () => {
    const id = runId ?? (await latest());
    if (!id) {
      console.error(`no runs to resume; start one with ${NAME} "<what to build>"`);
      return 1;
    }
    return finish(root, await withInterrupt((signal) => resumeLoop(root, id, { signal, log: (m) => console.log(m), progress: consoleProgress(), ...(ws ? { workspace: ws } : {}) })));
  }, async () => {
    const id = runId ?? (await latest());
    return id ? runLogPath(id, ws) : null;
  });
}
