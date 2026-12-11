import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { parse, stringify } from "yaml";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { execa } from "execa";
import { makeRepo } from "../helpers/repo.js";
import { ACCEPT, PLAN } from "../commands/helpers.js";
import { RULE_NAMES } from "../../src/rules/templates.js";

// What a new user does first, through the built CLI: init, then a run, with scripted agents in place of real tools.
// It catches what each step alone misses: what init writes refusing the run (dirty tree), the .pairloop folder
// breaking every snapshot, and a failing step hiding its cause.
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function setup(script: Record<string, unknown[]>) {
  const repo = await makeRepo();
  cleanups.push(repo.cleanup);
  const scratch = await mkdtemp(join(tmpdir(), "pairloop-e2e-"));
  cleanups.push(() => rm(scratch, { recursive: true, force: true }));
  const file = join(scratch, "script.json");
  await writeFile(file, JSON.stringify(script));
  const env = { NODE_ENV: "test", PAIRLOOP_FAKE_SCRIPT: file };
  const init = await execa("node", [cli, "init"], { cwd: repo.root, reject: false, env });
  expect(init.exitCode, init.stderr).toBe(0);
  expect(init.stdout).toContain("commit .pairloop/ (config.yaml, rules/ and .gitignore) so your team gets the same setup");
  // init leaves the project's own files alone: only its config, its rules and the run-state .gitignore are new
  const st = (await execa("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo.root })).stdout.split("\n").map((l) => l.slice(3)).sort();
  expect(st).toEqual([".pairloop/.gitignore", ".pairloop/config.yaml", ...RULE_NAMES.map((n) => `.pairloop/rules/${n}.md`)].sort());
  const run = (...args: string[]) => execa("node", [cli, ...args], { cwd: repo.root, reject: false, env, all: true });
  return { root: repo.root, run };
}

describe("e2e: init, then a run", () => {
  it("a fresh repo: init, then a run (a worktree run, init's default) ends accepted, exit 0, and apply brings the change in", async () => {
    const { root, run } = await setup({ planner: [{ output: PLAN }], implementer: [{ write: { "out.txt": "hello\n" } }], reviewer: [{ output: ACCEPT }] });
    const r = await run("write a file please");
    expect(r.exitCode, r.all).toBe(0);
    expect(r.all).toMatch(/accepted/);
    expect(r.all).toMatch(/^\[worktree\] /m);
    const [runId] = await readdir(join(root, ".pairloop", "runs"));
    // the files changed come first; the last thing said is how to take the change or drop it
    const said = r.all!.trim().split("\n");
    expect(said.at(-1)).toBe(`Take the changes: pairloop apply ${runId} · drop them: pairloop discard ${runId}`);
    expect(said.findIndex((l) => l.startsWith("Files changed:"))).toBeLessThan(said.findIndex((l) => l.startsWith("Worktree: ")));
    // the project's own files are left alone until the change is taken
    expect(existsSync(join(root, "out.txt"))).toBe(false);
    const [id] = await readdir(join(root, ".pairloop", "runs"));
    const status = JSON.parse(await readFile(join(root, ".pairloop", "runs", id!, "status.json"), "utf8"));
    expect(status.state).toBe("accepted");
    const files = (await execa("git", ["ls-tree", "-r", "--name-only", `refs/pairloop/${id}/start`], { cwd: root })).stdout;
    expect(files).not.toContain(".pairloop");
    const applied = await run("apply", id!);
    expect(applied.exitCode, applied.all).toBe(0);
    expect(await readFile(join(root, "out.txt"), "utf8")).toBe("hello\n");
  });

  it("with init's config and rules committed, a run (whose snapshots meet the ignored run state) ends accepted", async () => {
    const { root, run } = await setup({ planner: [{ output: PLAN }], implementer: [{ write: { "out.txt": "hello\n" } }], reviewer: [{ output: ACCEPT }] });
    await execa("git", ["add", ".pairloop"], { cwd: root });
    await execa("git", ["commit", "-q", "-m", "Add pairloop config and rules"], { cwd: root });
    const r = await run("write a file please");
    expect(r.exitCode, r.all).toBe(0);
    expect(r.all).toMatch(/accepted/);
  });

  it("an endpoint implementer that answers with an EDIT block changes only those lines, and the run is accepted", async () => {
    const plan = "## Goal\nSay hello in the README.\n\n## Files\n- `README.md`\n\n## Steps\n1. Add a line\n\n## Acceptance checks\n- `node -v`\n\n## Difficulty\neasy\n";
    const { root, run } = await setup({ planner: [{ output: plan }], reviewer: [{ output: ACCEPT }] });
    const prompts: string[] = [];
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        prompts.push(JSON.parse(body).messages.at(-1).content);
        const answer = "Here is the change.\n=== EDIT: README.md ===\n<<<<<<< SEARCH\n# test\n=======\n# test\n\nhello\n>>>>>>> REPLACE\n=== END EDIT ===\n";
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ choices: [{ message: { content: answer }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => server.close(() => r())));
    // init wrote whatever it found on this machine; the implementer becomes the stub endpoint
    const file = join(root, ".pairloop", "config.yaml");
    const config = parse(await readFile(file, "utf8"));
    config.roles.implementer = { endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, model: "stub" };
    await writeFile(file, stringify(config));
    const r = await run("say hello in the readme", "--here");
    expect(r.exitCode, r.all).toBe(0);
    expect(r.all).toMatch(/accepted/);
    expect(await readFile(join(root, "README.md"), "utf8")).toBe("# test\n\nhello\n");
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("=== EDIT: <path> ===");
  });

  it("a step that fails prints its cause, where its output is, and how to resume", async () => {
    const { root, run } = await setup({ planner: [{ output: PLAN }], implementer: [{ exitCode: 2, stderr: "warming up\nmodel not loaded" }] });
    const r = await run("write a file please");
    expect(r.exitCode, r.all).toBe(1);
    const [id] = await readdir(join(root, ".pairloop", "runs"));
    const lines = r.all!.split("\n");
    const at = lines.findIndex((l) => l.startsWith("Error during build: "));
    expect(lines.slice(at, at + 4)).toEqual([
      "Error during build: implementer failed: exited with code 2",
      "warming up",
      "model not loaded",
      `see .pairloop/runs/${id}/build-1.out.txt`,
    ]);
    // init makes runs work in a worktree: where the work is comes next, and the resume line last
    expect(lines.filter((l) => l.trim()).at(-1)).toBe(`Fix the cause, then pairloop resume ${id} runs build again.`);
    const out = await readFile(join(root, ".pairloop", "runs", id!, "build-1.out.txt"), "utf8");
    expect(out).toContain("## error\n\nexited with code 2\nwarming up\nmodel not loaded\n");
  });
});
