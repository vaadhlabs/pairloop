import { startMcpServer } from "../mcp/server.js";
import { hardStop } from "./common.js";

/** `pairloop mcp`: serves the tools over stdio for the repository the client was started in. Nothing is printed to stdout. */
export async function mcpCommand(root: string): Promise<number> {
  process.on("exit", hardStop);
  // same path as the CLI's second Ctrl-C: kill agents, save the run as interrupted, free the lock
  const stop = () => {
    hardStop();
    process.exit(130);
  };
  for (const s of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.once(s, stop);
  await startMcpServer({ root });
  return 0;
}
