import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { describe, expect, it } from "vitest";

const repo = fileURLToPath(new URL("..", import.meta.url));

// What a user can read: the code, the page, the plugin, the docs and the repo's own files.
const PATHS = ["src", "ui", "plugins", "docs", "examples", ".claude-plugin", "README.md", "CONTRIBUTING.md", "LICENSE", "package.json", ".gitignore"];
// The only places the old names may appear: the refusals for an old folder (project and member repo), and the hint for clearing old refs.
const MIGRATION = "this project still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
const MEMBER = "this repo still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
const CLEANUP = "git for-each-ref refs/relay";

/** Every `file:line:text` in PATHS matching the old names, tracked or new (ignored files left out). */
async function hits(): Promise<string[]> {
  const res = await execa(
    "git",
    ["grep", "--untracked", "-n", "-I", "-i", "-F", "-e", "relaykit", "-e", "RELAY_", "-e", "refs/relay", "-e", ".relay/", "--", ...PATHS],
    { cwd: repo, reject: false },
  );
  if (res.exitCode !== 0 && res.exitCode !== 1) throw new Error(res.stderr);
  return res.stdout.split("\n").filter(Boolean);
}

describe("name gate", () => {
  it("no file a user reads still says relaykit, RELAY_, refs/relay or .relay/, except the migration lines and one cleanup hint", async () => {
    const all = await hits();
    const left = all.filter((l) => !l.includes(MIGRATION) && !l.includes(MEMBER) && !l.includes(CLEANUP));
    expect(left).toEqual([]);
    expect(all.filter((l) => l.includes(CLEANUP))).toHaveLength(1);
  });
});
