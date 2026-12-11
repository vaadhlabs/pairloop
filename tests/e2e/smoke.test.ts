import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { execa } from "execa";
import { makeRepo } from "../helpers/repo.js";

// Calls whatever real agent tools are installed, which costs money. Runs only when PAIRLOOP_E2E=1.
const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));
const enabled = process.env.PAIRLOOP_E2E === "1";
const cleanups: Array<() => Promise<void>> = [];
afterAll(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe.skipIf(!enabled)("smoke: real tools", () => {
  it("smoke: a failing test gets a run that ends accepted or stopped for the human, and HEAD is unchanged", async () => {
    const repo = await makeRepo();
    cleanups.push(repo.cleanup);
    const { root } = repo;
    const git = async (...args: string[]) => (await execa("git", args, { cwd: root })).stdout;

    await writeFile(join(root, "package.json"), JSON.stringify({ name: "smoke", type: "module", scripts: { test: "node --test" } }, null, 2));
    await writeFile(join(root, "add.js"), "export function add(a, b) {\n  return a - b;\n}\n");
    await writeFile(
      join(root, "add.test.js"),
      'import { test } from "node:test";\nimport assert from "node:assert";\nimport { add } from "./add.js";\ntest("add adds", () => assert.equal(add(2, 3), 5));\n',
    );
    await git("add", "-A");
    await git("commit", "-q", "-m", "tiny failing function");
    const head = await git("rev-parse", "HEAD");

    const init = await execa("node", [cli, "init", "--yes"], { cwd: root, reject: false });
    expect(init.exitCode, init.stderr).toBe(0);

    const run = await execa("node", [cli, "make the test pass"], { cwd: root, reject: false, timeout: 20 * 60_000 });
    expect([0, 3], `${run.stdout}\n${run.stderr}`).toContain(run.exitCode);

    const runs = await readdir(join(root, ".pairloop", "runs"));
    expect(runs.length).toBe(1);
    const status = JSON.parse(await readFile(join(root, ".pairloop", "runs", runs[0]!, "status.json"), "utf8"));
    expect(status).toBeTruthy();

    expect(await git("rev-parse", "HEAD")).toBe(head);
  }, 25 * 60_000);
});
