import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { execa } from "execa";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/** A fresh git repo to run the CLI in, so no test ever runs it inside this checkout. */
async function scratchRepo(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-cli-")));
  await execa("git", ["init", "-q", "-b", "main"], { cwd: dir });
  return dir;
}

describe("cli", () => {
  it("--version prints package version", async () => {
    const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    const { stdout } = await execa("node", [cli, "--version"]);
    expect(stdout).toBe(pkg.version);
  });

  it("init has no --yes flag: nothing asks, so there is nothing to accept", async () => {
    // in a scratch folder, so a regression that accepts the flag can't write into this project
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-noyes-")));
    try {
      const res = await execa("node", [cli, "init", "--yes"], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toMatch(/unknown option '--yes'/);
      expect(existsSync(join(dir, ".pairloop"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    const help = await execa("node", [cli, "init", "--help"]);
    expect(help.stdout).not.toContain("--yes");
  });

  it("init --workspace writes the starter in the state folder through the built binary", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wsinit-")));
    try {
      await mkdir(join(dir, "a"));
      await execa("git", ["init", "-q"], { cwd: join(dir, "a") });
      await writeFile(join(dir, "w.code-workspace"), '{"folders":[{"path":"a"}]}');
      const res = await execa("node", [cli, "init", "--workspace", "w.code-workspace"], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
      expect(res.exitCode).toBe(0);
      expect(existsSync(join(dir, ".pairloop", "ws-w", "config.yaml"))).toBe(true);
      expect(existsSync(join(dir, ".pairloop", "ws-w", "rules", "shared.md"))).toBe(true);
      expect(existsSync(join(dir, "a", ".pairloop"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("--workspace is refused by a command that doesn't take it yet", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wsrefuse-")));
    try {
      const res = await execa("node", [cli, "bench", "tasks", "--workspace", "x"], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("--workspace isn't supported by bench yet");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("mcp starts outside a git repository and answers tools/list", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-mcp-norepo-")));
    try {
      const child = execa("node", [cli, "mcp"], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(dir) }, input: [
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } } }),
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        "",
      ].join("\n") });
      const res = await child;
      const replies = res.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect(replies.find((r) => r.id === 2)?.result?.tools).toHaveLength(3);
      expect(res.stderr).toBe("");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("--here, --worktree and --no-worktree on a command that isn't a run are refused, and nothing is written", async () => {
    const dir = await scratchRepo();
    try {
      for (const args of [["init", "--here"], ["--here", "runs"], ["doctor", "--worktree"], ["queue", "list", "--no-worktree"], ["status", "--here"]]) {
        const res = await execa("node", [cli, ...args], { cwd: dir, reject: false });
        expect(res.exitCode, args.join(" ")).toBe(1);
        expect(res.stderr, args.join(" ")).toBe("--here only applies to runs");
        expect(existsSync(join(dir, ".pairloop")), args.join(" ")).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("--allow-failing-tests on a command that doesn't start a run is refused, and nothing is written", async () => {
    const dir = await scratchRepo();
    try {
      for (const args of [["status", "--allow-failing-tests"], ["--allow-failing-tests", "runs"], ["resume", "--allow-failing-tests"]]) {
        const res = await execa("node", [cli, ...args], { cwd: dir, reject: false });
        expect(res.exitCode, args.join(" ")).toBe(1);
        expect(res.stderr, args.join(" ")).toBe("--allow-failing-tests only applies to new runs");
        expect(existsSync(join(dir, ".pairloop")), args.join(" ")).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("unknown command exits 1", async () => {
    const cwd = await scratchRepo();
    const res = await execa("node", [cli, "nope"], { cwd, reject: false });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toBe('a prompt needs more than one word, e.g. pairloop "add a health check endpoint"');
  });

  it("a mistyped command is suggested and nothing starts", async () => {
    const cwd = await scratchRepo();
    const res = await execa("node", [cli, "statsu"], { cwd, reject: false });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toBe('did you mean "pairloop status"?');
    const run = await execa("node", [cli, "run", "hello"], { cwd, reject: false });
    expect(run.exitCode).toBe(1);
    expect(run.stderr).toMatch(/more than one word/);
  });

  it("outside a git repository a command exits 1 and says why", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-nogit-")));
    try {
      const res = await execa("node", [cli, "status"], { cwd: dir, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(dir) } });
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toBe("run pairloop inside a git repository");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an empty prompt exits 1 with a usage hint", async () => {
    const cwd = await scratchRepo();
    const res = await execa("node", [cli, "run"], { cwd, reject: false });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/usage/);
  });

  it("install rejects an editor it does not know", async () => {
    const res = await execa("node", [cli, "install", "emacs"], { reject: false });
    expect(res.exitCode).toBe(1);
    expect(res.stderr).toMatch(/cursor|claude|vscode/);
  });

  it("help never starts a run", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-help-")));
    try {
      await execa("git", ["init", "-q"], { cwd: dir });
      for (const [args, text] of [[["help", "status"], /show the latest run/], [["help"], /Commands:/], [[], /Commands:/]] as const) {
        const res = await execa("node", [cli, ...args], { cwd: dir, reject: false });
        expect(res.exitCode).toBe(0);
        expect(res.stdout).toMatch(text);
      }
      expect(existsSync(join(dir, ".pairloop"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("a lone .code-workspace picked from the current folder is named in one line on stderr; a named one is not", async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wspick-")));
    try {
      await mkdir(join(dir, "a"));
      await execa("git", ["init", "-q"], { cwd: join(dir, "a") });
      await writeFile(join(dir, "w.code-workspace"), '{"folders":[{"path":"a"}]}');
      const env = { GIT_CEILING_DIRECTORIES: dirname(dir) };
      const line = `using workspace ${join(dir, "w.code-workspace")} (the only .code-workspace file here)`;
      const picked = await execa("node", [cli, "status"], { cwd: dir, reject: false, env });
      expect(picked.stderr.split("\n").filter((l) => l === line)).toHaveLength(1);
      expect(picked.stdout).not.toContain("using workspace");
      const named = await execa("node", [cli, "status", "--workspace", "w.code-workspace"], { cwd: dir, reject: false, env });
      expect(named.stderr).not.toContain("using workspace");
      expect(named.stdout).toBe(picked.stdout);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
