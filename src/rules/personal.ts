import { homedir } from "node:os";
import { isAbsolute, join, win32 } from "node:path";

/**
 * The user's own pairloop config folder, for everything personal on this machine (rules, profile.yaml).
 * PAIRLOOP_CONFIG_DIR (absolute) names it outright and wins; otherwise XDG_CONFIG_HOME (absolute) or ~/.config, or
 * %APPDATA% on Windows. A relative value is ignored: it would change meaning with the folder the command runs in.
 */
export function personalConfigDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const win = platform === "win32";
  const abs = (p: string | undefined): p is string => Boolean(p) && (win ? win32.isAbsolute(p!) : isAbsolute(p!));
  const j = win ? win32.join : join;
  if (abs(env.PAIRLOOP_CONFIG_DIR)) return env.PAIRLOOP_CONFIG_DIR;
  if (win) return j(abs(env.APPDATA) ? env.APPDATA : j(home, "AppData", "Roaming"), "pairloop");
  return j(abs(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : j(home, ".config"), "pairloop");
}

/** The user's own rules folder, applied to every run on this machine: `rules` in the personal config folder. */
export function personalRulesDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  return (platform === "win32" ? win32.join : join)(personalConfigDir(env, platform, home), "rules");
}
