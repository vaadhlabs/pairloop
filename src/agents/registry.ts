import { readFileSync } from "node:fs";
import { ConfigError } from "../config/load.js";
import type { Config, RoleConfig, RoleName } from "../config/schema.js";
import { FakeAgent, type FakeStep } from "./fake.js";
import { CommandAgent, templateAgent } from "./command.js";
import { EndpointAgent } from "./endpoint.js";
import { PRESETS } from "./presets.js";
import type { Agent } from "./types.js";

/** Only these presets can point at an endpoint of the user's choosing. */
const ENDPOINT_PRESETS = new Set(["aider"]);

/**
 * TEST-ONLY. When NODE_ENV is "test" and PAIRLOOP_FAKE_SCRIPT names a JSON file mapping a role to a FakeAgent
 * script, that role gets a FakeAgent. Outside tests the variable is ignored.
 */
function scriptedAgent(role: RoleName): Agent | null {
  const file = process.env.PAIRLOOP_FAKE_SCRIPT;
  if (process.env.NODE_ENV !== "test" || !file) return null;
  const scripts = JSON.parse(readFileSync(file, "utf8")) as Partial<Record<RoleName, FakeStep[]>>;
  const script = scripts[role];
  return script ? new FakeAgent(script) : null;
}

export function resolveAgent(config: Config, role: RoleName): Agent | null {
  const rc: RoleConfig | "none" = config.roles[role];
  if (rc === "none") return null;
  const scripted = scriptedAgent(role);
  if (scripted) return scripted;

  if (rc.agent) {
    // Config validation accepts a name from either list. If a name is in both,
    // the user's own template wins over the built-in preset.
    const tpl = config.agents[rc.agent];
    if (tpl) return templateAgent(rc.agent, tpl, rc);
    const preset = PRESETS[rc.agent];
    if (!preset) throw new ConfigError(`roles.${role}: unknown agent "${rc.agent}"`);
    if (rc.endpoint && !ENDPOINT_PRESETS.has(rc.agent)) {
      throw new ConfigError(`roles.${role}: ${rc.agent} can't use an endpoint; use aider, a custom agent, or drop agent to call the endpoint directly`);
    }
    return new CommandAgent(rc.agent, preset, rc);
  }

  if (rc.endpoint && rc.model) return new EndpointAgent({ ...rc, endpoint: rc.endpoint, model: rc.model });
  throw new ConfigError(`roles.${role}: needs an agent, or an endpoint and a model`);
}
