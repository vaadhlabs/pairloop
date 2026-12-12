import { mkdir, symlink, writeFile } from "node:fs/promises";
import { execa } from "execa";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doctorCommand } from "../../src/commands/doctor.js";
import { makeWorkspace, WS_ROLES } from "../helpers/workspace.js";

// endpoints nothing listens on: the role checks fail fast and no agent program is started
const ROLES = [
  "version: 1",
  "roles:",
  "  planner: { endpoint: 'http://127.0.0.1:1/v1', model: m }",
  "  implementer: { endpoint: 'http://127.0.0.1:1/v1', model: m }",
  "  reviewer: { endpoint: 'http://127.0.0.1:1/v1', model: m }",
  "  escalation: none",
];

let made: Awaited<ReturnType<typeof makeWorkspace>> | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await made?.cleanup();
});

describe("doctor --workspace", () => {
  it("ws doctor: reports each member's test command and a dirty member", async () => {
    made = await makeWorkspace({ extra: ["notes"], config: ROLES });
    const { ws, folder } = made;
    vi.stubEnv("PAIRLOOP_CONFIG_DIR", join(folder, "no-such-config"));
    await mkdir(join(folder, "api", ".pairloop"), { recursive: true });
    await writeFile(join(folder, "api", ".pairloop", "config.yaml"), [...WS_ROLES, "tests: { command: node -v }", ""].join("\n"));
    await writeFile(join(folder, "web", "dirty.txt"), "x\n");
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void out.push(m));

    expect(await doctorCommand(ws.folder, ws)).toBe(1); // nothing answers at the endpoint
    const text = out.join("\n");
    // the roles are checked once, from the workspace's config
    expect(text.match(/(?:ok  |FAIL|warn) planner: /g)).toHaveLength(1);
    expect(text).toMatch(/FAIL planner: no answer from http:\/\/127\.0\.0\.1:1\/v1/);
    expect(text).toMatch(new RegExp(`member api: ${join(folder, "api").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, branch \\S+, clean`));
    expect(text).toMatch(/member web: .*, branch \S+, changed/);
    expect(text).toMatch(/tests api: node -v/);
    expect(text).toMatch(/tests web: none \(web: no \.pairloop\/config\.yaml; no tests for it\)/);
    expect(text).toContain("skipped notes: not a git repository");
  });

  it("ws doctor: one note names the agent presets in use that weren't checked outside a git repo; claude-code and aider were", async () => {
    made = await makeWorkspace({
      config: ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: gemini }", "  reviewer: { agent: codex }", "  escalation: { agent: codex }"],
    });
    const { ws, folder } = made;
    vi.stubEnv("PAIRLOOP_CONFIG_DIR", join(folder, "no-such-config"));
    // no agent program can be found, so none is started; git still can
    const bin = join(folder, "only-git");
    await mkdir(bin);
    await symlink((await execa("git", ["--exec-path"])).stdout.trim() + "/git", join(bin, "git"));
    vi.stubEnv("PATH", bin);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((m: string) => void out.push(m));
    vi.spyOn(console, "error").mockImplementation((m: string) => void out.push(m));
    await doctorCommand(ws.folder, ws);
    const notes = out.filter((l) => l.includes("checked running in a folder that isn't a git repo"));
    expect(notes).toEqual([
      "warn workspace: gemini, codex haven't been checked running in a folder that isn't a git repo, which a workspace run's working folder is; if a step fails to start, read the tool's own error",
    ]);

    // claude-code and aider only: no note; nor in a single-repo doctor
    out.length = 0;
    await writeFile(join(ws.stateDir, "config.yaml"), ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: aider, model: m }", "  reviewer: { agent: claude-code }", "  escalation: none", ""].join("\n"));
    await doctorCommand(ws.folder, ws);
    expect(out.join("\n")).not.toContain("isn't a git repo");
  });
});

