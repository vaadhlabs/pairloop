import { roleConfig, roleEntries, type Config, type RoleConfig, type RoleName } from "./schema.js";

/**
 * The roles a run uses (`only` narrows it, as a solo bench arm runs the implementer alone), escalation once per entry
 * under its label (`escalation[2]`); "none" is never used.
 */
const used = (config: Config, only?: readonly RoleName[]): [string, RoleConfig][] => roleEntries(config, only).map((e) => [e.label, e.rc]);

/** Roles that run a CLI tool on its sign-in. A role with an endpoint is paid in cash and never counts. */
export function loginRoles(config: Config, only?: readonly RoleName[]): string[] {
  return used(config, only)
    .filter(([, rc]) => rc.agent && !rc.endpoint && rc.auth === "login")
    .map(([r]) => r);
}

/** One refusal per api_key role whose key variable is empty or unset. */
export function missingKeys(config: Config, only?: readonly RoleName[]): string[] {
  return used(config, only)
    .filter(([, rc]) => rc.auth === "api_key" && rc.api_key_env && !process.env[rc.api_key_env])
    .map(([r, rc]) => `roles.${r}: auth api_key needs the variable ${rc.api_key_env}, which is not set`);
}

/**
 * What an unattended run (the queue, bench) says about roles on a login: one warning each, or with
 * unattended.require_api_key one refusal each.
 */
export function unattendedLoginLines(config: Config, only?: readonly RoleName[]): { lines: string[]; refuse: boolean } {
  const roles = loginRoles(config, only);
  if (config.unattended.require_api_key) {
    return { refuse: roles.length > 0, lines: roles.map((r) => `roles.${r} uses a login; unattended.require_api_key is on`) };
  }
  return {
    refuse: false,
    lines: used(config, only)
      .filter(([r]) => roles.includes(r))
      .map(([r, rc]) => `roles.${r} uses your ${rc.agent} login; unattended runs should use an API key (auth: api_key) — see docs/config.md`),
  };
}

const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[?::1\]?|0\.0\.0\.0)$/;

/** How a role is paid, for doctor: `your claude-code login (a seat)`, `API key in NAME (cash)`, `endpoint host (cash)`. */
export function payLine(config: Config, role: RoleName, label: string = role): string | null {
  const rc = roleConfig(config, role);
  if (rc === "none") return null;
  if (rc.endpoint) {
    let host = "";
    try {
      host = new URL(rc.endpoint).hostname;
    } catch {
      /* an endpoint that isn't a URL is reported by the role's own check */
    }
    return LOCAL.test(host) ? `${label}: endpoint on this machine (free)` : `${label}: endpoint ${host || "(unreadable address)"} (cash)`;
  }
  if (rc.auth === "api_key") return `${label}: API key in ${rc.api_key_env ?? "(no variable named)"} (cash)`;
  return `${label}: your ${rc.agent ?? "tool"} login (a seat)`;
}
