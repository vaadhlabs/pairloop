import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

/**
 * The user's own rules folder, applied to every run on this machine. PAIRLOOP_CONFIG_DIR (absolute) names the
 * pairloop config folder outright and wins; otherwise XDG_CONFIG_HOME (absolute) or ~/.config, or %APPDATA% on
 * Windows. A relative value is ignored: it would change meaning with the folder the command runs in.
 */
export function personalRulesDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const win = platform === "win32";
  const abs = (p: string | undefined): p is string => Boolean(p) && (win ? win32.isAbsolute(p!) : isAbsolute(p!));
  const j = win ? win32.join : join;
  if (abs(env.PAIRLOOP_CONFIG_DIR)) return j(env.PAIRLOOP_CONFIG_DIR, "rules");
  if (win) return j(abs(env.APPDATA) ? env.APPDATA : j(home, "AppData", "Roaming"), "pairloop", "rules");
  return j(abs(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : j(home, ".config"), "pairloop", "rules");
}
