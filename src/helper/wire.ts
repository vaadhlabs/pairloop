import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRESETS } from "../agents/presets.js";
import type { Config, RoleName } from "../config/schema.js";
import { NAME } from "../constants.js";
import { writeAtomic } from "../util/fs.js";

export const HELPER_SERVER = `${NAME}-helper`;
export const HELPER_RULE = `Use the ${HELPER_SERVER} tools for searching and reading files; write the code yourself.`;

export type HelperStep = "build" | "fix" | "escalate";

/** The role's helper block, for the two roles that may have one. */
export function roleHelper(config: Config, role: RoleName) {
  const rc = config.roles[role];
  return rc !== "none" && (role === "implementer" || role === "escalation") ? rc.helper : undefined;
}

/** Can the role's agent be handed an MCP config? Only a built-in preset with `helperArgs` can. */
export function helperSupported(config: Config, role: RoleName): boolean {
  const rc = config.roles[role];
  if (rc === "none" || !rc.agent || config.agents[rc.agent]) return false;
  return !!PRESETS[rc.agent]?.helperArgs;
}

/** The one-line note when a role names a helper its agent can't use; null when there is nothing to say. */
export function helperIgnoredNote(config: Config, role: RoleName): string | null {
  if (!roleHelper(config, role) || helperSupported(config, role)) return null;
  const rc = config.roles[role];
  const who = rc !== "none" && rc.agent ? rc.agent : "an endpoint role";
  return `${role}: ${who} can't use a helper yet; it will be ignored`;
}

/** The CLI file of the pairloop that is running (dist/cli.js), so the helper is the same version. */
export function cliEntry(): string {
  return fileURLToPath(new URL("../cli.js", import.meta.url));
}

/**
 * Writes `<runDir>/helper.json` (for the server) and `<runDir>/mcp-<step>.json` (for the agent) and returns the
 * mcp file's path. The key's value is never written: helper.json names the variable, and the mcp file asks
 * the agent to pass that variable through by name. In a workspace run `root` is the working folder and `members`
 * names each member's tree; the helper then reads only files visible in a member.
 */
export async function writeHelperFiles(
  runDir: string,
  root: string,
  step: HelperStep,
  helper: { endpoint: string; model: string; api?: "openai" | "anthropic" | undefined; api_key_env?: string | null | undefined },
  members?: ReadonlyArray<{ name: string; tree: string }>,
  cost?: { auth: "login" | "api_key"; prices: Config["prices"] },
): Promise<string> {
  const listed = members ? { members: members.map((m) => ({ name: m.name, tree: m.tree })) } : {};
  await writeAtomic(join(runDir, "helper.json"), JSON.stringify({ root, ...listed, ...helper, ...(cost ?? {}), step }, null, 2) + "\n");
  const server: Record<string, unknown> = {
    command: process.execPath,
    args: [cliEntry(), "helper", "--run-dir", runDir],
  };
  if (helper.api_key_env) server.env = { [helper.api_key_env]: `\${${helper.api_key_env}}` };
  const file = join(runDir, `mcp-${step}.json`);
  await writeAtomic(file, JSON.stringify({ mcpServers: { [HELPER_SERVER]: server } }, null, 2) + "\n");
  return file;
}

export const removeMcpFile = (file: string): Promise<void> => rm(file, { force: true });
