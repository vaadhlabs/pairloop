import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { readWorkspace, type Workspace } from "../../src/workspace/file.js";

export const WS_ROLES = ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }", "  reviewer: { agent: claude-code }", "  escalation: none"];

export const git = async (dir: string, ...a: string[]) => (await execa("git", a, { cwd: dir })).stdout.trim();

/** A git repo `name` in `folder` with a README committed; extra files are committed too. */
export async function memberRepo(folder: string, name: string, files: Record<string, string> = {}): Promise<string> {
  const dir = join(folder, name);
  await mkdir(dir);
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.name", "Pairloop Test");
  await git(dir, "config", "user.email", "pairloop@example.com");
  await git(dir, "config", "commit.gpgsign", "false");
  for (const [f, c] of Object.entries({ "README.md": `# ${name}\n`, ...files })) {
    await mkdir(join(dir, f, ".."), { recursive: true });
    await writeFile(join(dir, f), c);
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "initial");
  return dir;
}

/**
 * A temp folder holding repos `api` and `web` (plus `extra` plain folders listed in the workspace too) and
 * `shop.code-workspace`, with the workspace's config written. `config` replaces the roles part of the config.
 */
export async function makeWorkspace(opts: { extra?: string[]; config?: string[]; entries?: Array<{ path: string; name?: string }> } = {}): Promise<{ folder: string; ws: Workspace; cleanup(): Promise<void> }> {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wsui-")));
  await memberRepo(folder, "api");
  await memberRepo(folder, "web");
  for (const e of opts.extra ?? []) await mkdir(join(folder, e));
  const entries = opts.entries ?? [{ path: "api" }, { path: "web" }, ...(opts.extra ?? []).map((path) => ({ path }))];
  const file = join(folder, "shop.code-workspace");
  await writeFile(file, JSON.stringify({ folders: entries }, null, "\t"));
  const ws = await readWorkspace(file);
  await mkdir(ws.stateDir, { recursive: true });
  await writeFile(join(ws.stateDir, "config.yaml"), [...(opts.config ?? WS_ROLES), ""].join("\n"));
  return { folder, ws, cleanup: () => rm(folder, { recursive: true, force: true }) };
}

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

/**
 * Runs the pairloop command a hint line prints, exactly as printed, through `sh` with the built binary, from a folder
 * that is no git repo and holds no workspace file: only the `--workspace` in the hint can lead it to the run.
 * `env` is added to NODE_ENV=test (so PAIRLOOP_FAKE_SCRIPT can stand in for the agents).
 */
export async function runHint(line: string, env: Record<string, string> = {}) {
  const m = /pairloop ((?:resume|restore|apply|discard) [^;]*?--workspace (?:'[^']*'|"[^"]*"|\S+))/.exec(line);
  if (!m) throw new Error(`no pairloop command with --workspace in: ${line}`);
  const away = await realpath(await mkdtemp(join(tmpdir(), "pairloop-away-")));
  try {
    const res = await execa("sh", ["-c", `node ${JSON.stringify(cli)} ${m[1]}`], {
      cwd: away,
      reject: false,
      env: { GIT_CEILING_DIRECTORIES: dirname(away), NODE_ENV: "test", ...env },
    });
    return { command: m[1]!, exitCode: res.exitCode, stdout: res.stdout, stderr: res.stderr };
  } finally {
    await rm(away, { recursive: true, force: true });
  }
}
