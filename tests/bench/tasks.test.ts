import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadTasks } from "../../src/bench/tasks.js";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "bench-tasks-")); });
afterEach(() => rm(dir, { recursive: true, force: true }));

const task = async (name: string, yaml?: string) => {
  await mkdir(join(dir, name));
  if (yaml !== undefined) await writeFile(join(dir, name, "task.yaml"), yaml);
};

describe("bench tasks", () => {
  it("tasks: loads folders with task.yaml and rejects one without check", async () => {
    await task("b-two", "prompt: do two\ncheck: test -f two.txt\ntimeout_s: 30\n");
    await task("a-one", "prompt: do one\ncheck: test -f one.txt\n");
    await task("notes");
    await writeFile(join(dir, "README.md"), "x");
    const tasks = await loadTasks(dir);
    expect(tasks.map((t) => t.name)).toEqual(["a-one", "b-two"]);
    expect(tasks[0]).toMatchObject({ prompt: "do one", check: "test -f one.txt", timeout_s: 900, dir: join(dir, "a-one") });
    expect(tasks[1]?.timeout_s).toBe(30);

    await task("c-bad", "prompt: no check here\n");
    await expect(loadTasks(dir)).rejects.toThrow(/c-bad.*check/);
  });

  it("tasks: a missing prompt names the folder", async () => {
    await task("d-bad", "check: true\n");
    await expect(loadTasks(dir)).rejects.toThrow(/d-bad.*prompt/);
  });
});
