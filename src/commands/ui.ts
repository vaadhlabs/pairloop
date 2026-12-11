import { spawn } from "node:child_process";
import { startUiServer } from "../ui/server.js";
import type { Workspace } from "../workspace/file.js";
import { guard } from "./common.js";

/** Opens the URL with the platform's opener. A failure is ignored: the URL is printed anyway. */
function openUrl(url: string): void {
  const [cmd, args]: [string, string[]] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* ignored */
  }
}

/** `pairloop ui`, or `ui --workspace <file>`: the page then edits the workspace's config and its three levels of rules. */
export async function uiCommand(root: string, opts: { port?: number; open?: boolean }, ws?: Workspace): Promise<number> {
  return guard(async () => {
    const ui = await startUiServer(root, { port: opts.port, ...(ws ? { workspace: ws } : {}) });
    if (ws) console.log(`Workspace ${ws.file}`);
    console.log(ui.url);
    console.log("Press Ctrl-C to stop; it also stops after 30 minutes without a request.");
    if (opts.open !== false) openUrl(ui.url);
    const stop = () => void ui.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    await ui.closed;
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    return 0;
  });
}
