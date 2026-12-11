import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const PLAN = `## Goal\nWrite a file.\n\n## Files\n- \`out.txt\`\n\n## Steps\n1. Write out.txt\n\n## Acceptance checks\n- \`node -v\`\n\n## Difficulty\neasy\n`;

export const ACCEPT = JSON.stringify({ verdict: "accept", summary: "looks right", findings: [] });

export async function writeConfig(root: string, extra = ""): Promise<void> {
  await mkdir(join(root, ".pairloop"), { recursive: true });
  await writeFile(
    join(root, ".pairloop", "config.yaml"),
    [
      "version: 1",
      "roles:",
      "  planner: { agent: claude-code }",
      "  implementer: { agent: codex }",
      "  reviewer: { agent: claude-code }",
      "  escalation: none",
      "tests: { command: null }",
      extra,
      "",
    ].join("\n"),
  );
}

/** A PAIRLOOP_FAKE_SCRIPT file that plans, writes out.txt and accepts. */
export async function writeScript(dir: string, planner: unknown[] = [{ output: PLAN }]): Promise<string> {
  const file = join(dir, "fake-script.json");
  await writeFile(
    file,
    JSON.stringify({ planner, implementer: [{ write: { "out.txt": "hello\n" } }], reviewer: [{ output: ACCEPT }] }),
  );
  return file;
}
