// Manifest formats checked against Claude Code docs on 2026-12-11:
//   https://code.claude.com/docs/en/plugin-marketplaces
//   https://code.claude.com/docs/en/plugins-reference
// (marketplace: name, owner, plugins[{name, source "./path"}]; plugin: .claude-plugin/plugin.json
// with name; commands/ and .mcp.json at the plugin root.)
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..", "..");
const json = (p: string) => JSON.parse(readFileSync(join(root, p), "utf8"));

describe("plugin", () => {
  it("marketplace lists pairloop and every referenced path exists", () => {
    const m = json(".claude-plugin/marketplace.json");
    expect(typeof m.name).toBe("string");
    expect(m.owner?.name).toBeTruthy();
    const entry = m.plugins.find((p: { name: string }) => p.name === "pairloop");
    expect(entry).toBeTruthy();
    expect(entry.source).toMatch(/^\.\//);
    expect(entry.source).not.toContain("..");
    const dir = join(root, entry.source);
    expect(existsSync(join(dir, ".claude-plugin", "plugin.json"))).toBe(true);
    expect(json(join(entry.source, ".claude-plugin", "plugin.json")).name).toBe("pairloop");
    expect(existsSync(join(dir, "commands", "pairloop.md"))).toBe(true);
    expect(existsSync(join(dir, ".mcp.json"))).toBe(true);
  });

  it("command file tells the agent to call the pairloop_run tool or run npx @tensorcost/pairloop, and never to commit", () => {
    const t = readFileSync(join(root, "plugins/pairloop/commands/pairloop.md"), "utf8");
    expect(t).toMatch(/^---\n[\s\S]*?description:/);
    expect(t).toContain("pairloop_run");
    expect(t).toContain("pairloop_resume");
    expect(t).toContain("$ARGUMENTS");
    expect(t).toMatch(/never (commit|run git commit)/i);
    expect(t).toMatch(/never[^.]*push/i);
  });

  it("command file's terminal fallback passes the request through a file, never inside a shell string", () => {
    const t = readFileSync(join(root, "plugins/pairloop/commands/pairloop.md"), "utf8");
    expect(t).toMatch(/npx @tensorcost\/pairloop run -f <file>/);
    // npx with the bare command name would fetch whatever unscoped "pairloop" package npm has, not this one
    expect(t).not.toMatch(/npx pairloop\b/);
    expect(t).not.toMatch(/npx @tensorcost\/pairloop ["'`]?</);
    expect(t).toMatch(/temp(orary)? file/i);
    expect(t).toMatch(/exit code 1/i);
  });

  it(".mcp.json starts npx pairloop mcp, pinned to the major version, without a prompt", () => {
    const c = json("plugins/pairloop/.mcp.json");
    const s = c.mcpServers.pairloop;
    expect(s.command).toBe("npx");
    expect(s.args).toEqual(["-y", "@tensorcost/pairloop@0", "mcp"]);
  });

  it("package files do not ship plugins/", () => {
    expect(json("package.json").files).not.toContain("plugins");
  });
});
