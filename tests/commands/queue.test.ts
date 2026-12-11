import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queueAddCommand, queueListCommand, queueRemoveCommand, queueWorkCommand } from "../../src/commands/queue.js";
import { removeLiveWorktreesSync } from "../../src/git/git.js";
import { claimQueued, listQueued } from "../../src/queue/store.js";
import { makeRepo } from "../helpers/repo.js";
import { writeConfig, writeScript } from "./helpers.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

let repo: Awaited<ReturnType<typeof makeRepo>>;
let scratch: string;
let out: string[];

beforeEach(async () => {
  repo = await makeRepo();
  scratch = await mkdtemp(join(tmpdir(), "pairloop-script-"));
  await writeConfig(repo.root);
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeLiveWorktreesSync();
  await repo.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

describe("queue commands", () => {
  it("queue add / list / remove", async () => {
    expect(await queueListCommand(repo.root)).toBe(0);
    expect(out).toEqual(["The queue is empty."]);
    out.length = 0;

    expect(await queueAddCommand(repo.root, "add a health check endpoint")).toBe(0);
    expect(await queueAddCommand(repo.root, "fix\nthe login form", { fromFile: true })).toBe(0);
    const [a, b] = await listQueued(repo.root);
    expect(out[0]).toBe(`Queued ${a!.id}. ${"pairloop"} queue work starts it.`);
    out.length = 0;

    await claimQueued(repo.root, b!);
    expect(await queueListCommand(repo.root)).toBe(0);
    expect(out).toEqual([`${a!.id}  waiting  add a health check endpoint`, `${b!.id}  running  fix`]);
    out.length = 0;

    expect(await queueRemoveCommand(repo.root, b!.id)).toBe(1);
    expect(out.join("\n")).toMatch(new RegExp(`${b!.id} is running; it leaves the queue when its run ends`));
    out.length = 0;
    expect(await queueRemoveCommand(repo.root, "20990101-000000-0000")).toBe(1);
    expect(out.join("\n")).toMatch(/nothing in the queue is called 20990101-000000-0000/);
    out.length = 0;
    expect(await queueRemoveCommand(repo.root, a!.id)).toBe(0);
    expect(out).toEqual([`Removed ${a!.id}.`]);
  });

  it("queue add: an empty or one-word prompt is refused", async () => {
    expect(await queueAddCommand(repo.root, "  ")).toBe(1);
    expect(await queueAddCommand(repo.root, "statsu")).toBe(1);
    expect(out.join("\n")).toMatch(/did you mean "pairloop status"\?/);
    expect(await listQueued(repo.root)).toEqual([]);
  });

  it("queue work: runs every item and exits 0 with a tally", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    await queueAddCommand(repo.root, "write the first file");
    await queueAddCommand(repo.root, "write the second file");
    out.length = 0;
    expect(await queueWorkCommand(repo.root)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/Queue done: 2 runs, 2 accepted\./);
    expect(text).toMatch(/^\[[0-9a-f]{4}\] started /m);
    expect(await listQueued(repo.root)).toEqual([]);
  });

  it("cli: queue add -f, list and work through the built binary", async () => {
    const script = await writeScript(scratch);
    const file = join(scratch, "prompt.md");
    await writeFile(file, "write a file from a prompt file\n");
    // one slot, two items: the worker waits on a full house, and the process must still exit when it's done
    await writeConfig(repo.root, "parallel: { max: 1 }");
    const env = { NODE_ENV: "test", PAIRLOOP_FAKE_SCRIPT: script };
    const add = await execa("node", [cli, "queue", "add", "-f", file], { cwd: repo.root, env, reject: false });
    expect(add.exitCode).toBe(0);
    expect((await execa("node", [cli, "queue", "add", "write a second file please"], { cwd: repo.root, env, reject: false })).exitCode).toBe(0);
    const list = await execa("node", [cli, "queue", "list"], { cwd: repo.root, env, reject: false });
    expect(list.stdout).toMatch(/waiting {2}write a file from a prompt file\n.*waiting {2}write a second file please/);
    const work = await execa("node", [cli, "queue", "work"], { cwd: repo.root, env, reject: false, timeout: 20_000 });
    expect(work.timedOut).toBe(false);
    expect(work.exitCode).toBe(0);
    expect(work.stdout).toMatch(/Queue done: 2 runs, 2 accepted\./);
  }, 30_000);
});
