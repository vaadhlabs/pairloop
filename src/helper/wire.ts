import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRESETS } from "../agents/presets.js";
import { forEscalation, roleConfig, type Config, type RoleName } from "../config/schema.js";
import type { StepContext } from "../steps/plan.js";
import { NAME } from "../constants.js";
import { writeAtomic } from "../util/fs.js";
import { spendDirOf } from "../cost/limits.js";

export const HELPER_SERVER = `${NAME}-helper`;
export const HELPER_RULE = `Use the ${HELPER_SERVER} tools for searching and reading files; write the code yourself.`;
/** The rule for the planner and the reviewer, which only read: telling them to write code would invite wasted turns. */
export const HELPER_READ_RULE = `Use the ${HELPER_SERVER} tools for searching and reading files.`;

/** The rule line a step's agent gets with its helper. */
export const helperRule = (step: HelperStep): string => (step === "plan" || step === "review" ? HELPER_READ_RULE : HELPER_RULE);

export type HelperStep = "plan" | "build" | "fix" | "escalate" | "review";

/** The role's helper block, if it has one. */
export function roleHelper(config: Config, role: RoleName) {
  const rc = roleConfig(config, role);
  return rc !== "none" ? rc.helper : undefined;
}

/** Can the role's agent be handed an MCP config? Only a built-in preset with `helperArgs` can. */
export function helperSupported(config: Config, role: RoleName): boolean {
  const rc = roleConfig(config, role);
  if (rc === "none" || !rc.agent || config.agents[rc.agent]) return false;
  return !!PRESETS[rc.agent]?.helperArgs;
}

/** The one-line note when a role names a helper its agent can't use; null when there is nothing to say. */
export function helperIgnoredNote(config: Config, role: RoleName): string | null {
  if (!roleHelper(config, role) || helperSupported(config, role)) return null;
  const rc = roleConfig(config, role);
  const who = rc !== "none" && rc.agent ? rc.agent : "an endpoint role";
  return `${role}: ${who} can't use a helper yet; it will be ignored`;
}

/**
 * The one-line note when the reviewer names a helper but review.mode is single_call: that reviewer runs with no tools,
 * so it can't call the helper (only a hard plan gets tools back). Null when there is nothing to say.
 */
export function helperUnusedNote(config: Config, role: RoleName): string | null {
  if (role !== "reviewer" || !roleHelper(config, role) || helperIgnoredNote(config, role)) return null;
  if (config.review.mode !== "single_call") return null;
  const rc = config.roles[role];
  if (!rc.agent || !PRESETS[rc.agent]?.canDisableTools) return null;
  return "review.mode is single_call, so the reviewer runs without tools and the helper is unused (a hard plan still gets tools)";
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
  cost?: { auth: "login" | "api_key"; prices: Config["prices"]; spend_dir?: string },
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

/**
 * Runs `fn` with the role's helper wired in: writes the helper files, hands over the MCP config path and the rule line
 * to add to the system text, and removes the mcp file afterwards, even when `fn` throws. A role with no helper, or an
 * agent that can't take one, gets no path and an empty suffix; `fn` still runs.
 */
export async function withHelper<T>(
  ctx: StepContext,
  role: RoleName,
  step: HelperStep,
  fn: (h: { mcpConfigPath?: string; ruleSuffix: string }) => Promise<T>,
): Promise<T> {
  // an escalation step runs the entry the run is on
  const config = role === "escalation" ? forEscalation(ctx.config, ctx.status.escalation_index ?? 0) : ctx.config;
  const helper = roleHelper(config, role);
  if (!helper || !helperSupported(config, role)) return fn({ ruleSuffix: "" });
  const rc = roleConfig(config, role);
  // in a workspace run the helper reads the members' files, by paths that start with the member's name
  const members = ctx.workspace ? ctx.members : undefined;
  const file = await writeHelperFiles(ctx.runDir, ctx.root, step, helper, members, {
    auth: rc !== "none" ? (rc.auth ?? "login") : "login",
    prices: ctx.config.prices,
    // the day ledger the run counts against, which isn't always beside the run folder (a bench run's isn't)
    spend_dir: spendDirOf(ctx),
  });
  try {
    return await fn({ mcpConfigPath: file, ruleSuffix: `\n\n${helperRule(step)}` });
  } finally {
    await removeMcpFile(file);
  }
}
