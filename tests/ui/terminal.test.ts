import { describe, expect, it } from "vitest";
import { shellLine, terminalPlans } from "../../src/ui/terminal.js";

describe("opening a terminal to sign in", () => {
  it("terminal: the command line quotes every word and starts in the project", () => {
    expect(shellLine(["/opt/my tools/claude", "auth", "login"], "/work/it's here")).toBe(
      "cd '/work/it'\\''s here' && '/opt/my tools/claude' 'auth' 'login'",
    );
  });

  it("terminal: macOS asks Terminal to run the line, escaped for AppleScript", () => {
    const [plan] = terminalPlans("darwin", ["/usr/local/bin/claude", "auth", "login"], '/w/a "b"');
    expect(plan).toEqual({
      bin: "osascript",
      args: [
        "-e",
        'tell application "Terminal" to do script "cd \'/w/a \\"b\\"\' && \'/usr/local/bin/claude\' \'auth\' \'login\'"',
        "-e",
        'tell application "Terminal" to activate',
      ],
      wait: true,
    });
  });

  it("terminal: Linux tries the usual terminals and keeps the window open", () => {
    const plans = terminalPlans("linux", ["claude", "auth", "login"], "/w");
    expect(plans.map((p) => p.bin)).toEqual(["x-terminal-emulator", "gnome-terminal", "konsole", "xterm"]);
    expect(plans[1]!.args).toEqual(["--", "sh", "-c", "cd '/w' && 'claude' 'auth' 'login'; echo; echo 'You can close this window.'; read _"]);
  });

  it("terminal: Windows opens a new console that stays open", () => {
    const [plan] = terminalPlans("win32", ["C:\\tools\\cursor-agent.cmd", "login"], "C:\\w");
    expect(plan).toEqual({ bin: "cmd.exe", args: ["/c", "start", "pairloop sign-in", "/d", "C:\\w", "cmd.exe", "/k", "C:\\tools\\cursor-agent.cmd", "login"], wait: true });
  });
});
