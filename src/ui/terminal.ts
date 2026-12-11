import { spawn } from "node:child_process";
import { findOnPath } from "../detect/detect.js";

/** Opens a terminal window that runs argv in cwd and stays open. Resolves false when no terminal could be started. */
export type TerminalOpener = (argv: string[], cwd: string) => Promise<boolean>;

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A POSIX shell line that runs argv from cwd, every word quoted. */
export function shellLine(argv: string[], cwd: string): string {
  return `cd ${q(cwd)} && ${argv.map(q).join(" ")}`;
}

const appleString = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/** The ways to open a terminal on this platform, tried in order. */
export function terminalPlans(platform: NodeJS.Platform, argv: string[], cwd: string): Array<{ bin: string; args: string[]; wait?: true }> {
  if (platform === "darwin") {
    return [{ bin: "osascript", args: ["-e", `tell application "Terminal" to do script ${appleString(shellLine(argv, cwd))}`, "-e", 'tell application "Terminal" to activate'], wait: true }];
  }
  if (platform === "win32") {
    // start's first quoted argument is the window title; /k keeps the console open after the sign-in finishes
    return [{ bin: "cmd.exe", args: ["/c", "start", "pairloop sign-in", "/d", cwd, "cmd.exe", "/k", ...argv], wait: true }];
  }
  // a sign-in prints a link or a code, so the window must stay open until the user is done with it
  const line = `${shellLine(argv, cwd)}; echo; echo 'You can close this window.'; read _`;
  return [
    { bin: "x-terminal-emulator", args: ["-e", "sh", "-c", line] },
    { bin: "gnome-terminal", args: ["--", "sh", "-c", line] },
    { bin: "konsole", args: ["-e", "sh", "-c", line] },
    { bin: "xterm", args: ["-e", "sh", "-c", line] },
  ];
}

/** Tries each plan whose program is on PATH; the first that starts wins. Never throws. */
export const openTerminal: TerminalOpener = async (argv, cwd) => {
  for (const plan of terminalPlans(process.platform, argv, cwd)) {
    if (!(await findOnPath(plan.bin))) continue;
    const started = await new Promise<boolean>((resolve) => {
      try {
        // osascript and `start` hand the command to Terminal or a new console and exit at once: their exit code
        // says whether it worked (osascript fails when macOS hasn't allowed control of Terminal)
        const child = spawn(plan.bin, plan.args, { detached: !plan.wait, stdio: "ignore", windowsHide: false });
        child.once("error", () => resolve(false));
        if (plan.wait) {
          const timer = setTimeout(() => resolve(false), 15_000);
          child.once("exit", (code) => {
            clearTimeout(timer);
            resolve(code === 0);
          });
        } else {
          child.once("spawn", () => {
            child.unref();
            resolve(true);
          });
        }
      } catch {
        resolve(false);
      }
    });
    if (started) return true;
  }
  return false;
};
