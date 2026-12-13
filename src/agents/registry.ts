import { readFileSync } from "node:fs";
import { ConfigError } from "../config/load.js";
import { escalationList, roleConfig, type Config, type RoleConfig, type RoleName } from "../config/schema.js";
import { FakeAgent, type FakeStep } from "./fake.js";
import { CommandAgent, templateAgent } from "./command.js";
import { EndpointAgent } from "./endpoint.js";
import { PRESETS } from "./presets.js";
import type { Agent } from "./types.js";

/** Only these presets can point at an endpoint of the user's choosing. */
const ENDPOINT_PRESETS = new Set(["aider"]);

/**
 * TEST-ONLY. When NODE_ENV is "test" and PAIRLOOP_FAKE_SCRIPT names a JSON file mapping a role to a FakeAgent
 * script, that role gets a FakeAgent; a later escalation entry is keyed `escalation[2]`, `escalation[3]`… Outside tests
 * the variable is ignored.
 */
function scriptedAgent(key: string): Agent | null {
  const file = process.env.PAIRLOOP_FAKE_SCRIPT;
  if (process.env.NODE_ENV !== "test" || !file) return null;
  const scripts = JSON.parse(readFileSync(file, "utf8")) as Record<string, FakeStep[] | undefined>;
  const script = scripts[key];
  return script ? new FakeAgent(script) : null;
}

/** The role's agent; for escalation, the one of entry `index` (the first when left out). Null when there is none. */
export function resolveAgent(config: Config, role: RoleName, index = 0): Agent | null {
  const rc: RoleConfig | "none" = roleConfig(config, role, index);
  if (rc === "none") return null;
  // named as doctor names it: every entry of a list of several by its place, counted from 1
  const where = role === "escalation" && escalationList(config.roles.escalation).length > 1 ? `roles.escalation[${index + 1}]` : `roles.${role}`;
  const scripted = scriptedAgent(index ? `escalation[${index + 1}]` : role);
  if (scripted) return scripted;

  if (rc.agent) {
    // Config validation accepts a name from either list. If a name is in both,
    // the user's own template wins over the built-in preset.
    const tpl = config.agents[rc.agent];
    if (tpl) return templateAgent(rc.agent, tpl, rc);
    const preset = PRESETS[rc.agent];
    if (!preset) throw new ConfigError(`${where}: unknown agent "${rc.agent}"`);
    if (rc.endpoint && !ENDPOINT_PRESETS.has(rc.agent)) {
      throw new ConfigError(`${where}: ${rc.agent} can't use an endpoint; use aider, a custom agent, or drop agent to call the endpoint directly`);
    }
    return new CommandAgent(rc.agent, preset, rc);
  }

  if (rc.endpoint && rc.model) return new EndpointAgent({ ...rc, endpoint: rc.endpoint, model: rc.model });
  throw new ConfigError(`${where}: needs an agent, or an endpoint and a model`);
}
