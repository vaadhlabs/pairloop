import { resolve } from "node:path";
import { startHelperServer } from "../helper/server.js";

/**
 * `pairloop helper --run-dir <dir>`: serves the helper tools over stdio. Started by pairloop itself for an
 * agent step, not typed by people. Nothing is printed to stdout; a bad run folder is reported on stderr.
 */
export async function helperCommand(runDir: string): Promise<number> {
  await startHelperServer({ runDir: resolve(runDir) });
  return 0;
}
