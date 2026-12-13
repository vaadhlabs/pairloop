import { loadConfig, loadWorkspaceConfig, type RoleName } from "../config/load.js";
import { ROLES, roleChecks, roleConfig } from "../config/schema.js";
import { listModels, modelSourceName } from "../agents/models.js";
import type { Workspace } from "../workspace/file.js";
import { guard, UserError } from "./common.js";

/**
 * `pairloop models [role]`: per role (or the one named), its tool or endpoint and the models it offers, one per line
 * as `id  label`, the configured one marked with `*`. A configured id the list lacks is shown too, so the line that
 * matters is never missing. `refresh` skips the 24 h cache.
 */
export async function modelsCommand(root: string, role: string | undefined, opts: { refresh?: boolean; workspace?: Workspace } = {}): Promise<number> {
  return guard(async () => {
    if (role !== undefined && !(ROLES as readonly string[]).includes(role)) throw new UserError(`no role named ${role}; the roles are ${ROLES.join(", ")}`);
    const config = opts.workspace ? await loadWorkspaceConfig(opts.workspace) : await loadConfig(root);
    const roles = role ? [role as RoleName] : ROLES;
    const custom = Object.keys(config.agents);
    // an escalation list lists each entry's models under its own label
    for (const [i, { role: name, label: r, config: c }] of roleChecks(config, roles).entries()) {
      if (i) console.log("");
      const rc = roleConfig(c, name);
      if (rc === "none") {
        console.log(`${r}: none`);
        continue;
      }
      console.log(`${r}: ${modelSourceName(rc)}${rc.model ? `, model ${rc.model}` : ", the tool's default model"}`);
      const list = await listModels(rc, { custom, ...(opts.refresh ? { refresh: true } : {}) });
      const mark = (id: string) => (id === rc.model ? "* " : "  ");
      for (const m of list.models) console.log(`${mark(m.id)}${m.id}${m.label && m.label !== m.id ? `  ${m.label}` : ""}`);
      if (rc.model && !list.models.some((m) => m.id === rc.model)) console.log(`* ${rc.model}  (not in the list)`);
      if (list.note) console.log(`  ${list.note}`);
    }
    return 0;
  });
}
