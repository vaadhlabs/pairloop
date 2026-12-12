import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execa } from "execa";
import { loadTasks, resolveTaskRefs } from "../../src/bench/tasks.js";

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

  it("tasks: reads base and hidden, and rejects a hidden path that leaves the repository", async () => {
    await task("a", "prompt: p\ncheck: c\nbase: abc123\nhidden:\n  from: def456\n  paths: [test/a.test.js]\n");
    const [t] = await loadTasks(dir);
    expect(t).toMatchObject({ base: "abc123", hidden: { from: "def456", paths: ["test/a.test.js"] } });
    for (const bad of ["../x.js", "/etc/passwd", "a/../../x"]) {
      await task("a", `prompt: p\ncheck: c\nhidden:\n  from: def456\n  paths: [${JSON.stringify(bad)}]\n`).catch(() => {});
      await writeFile(join(dir, "a", "task.yaml"), `prompt: p\ncheck: c\nhidden:\n  from: def456\n  paths: [${JSON.stringify(bad)}]\n`);
      await expect(loadTasks(dir)).rejects.toThrow("task a: hidden paths must be inside the repository");
    }
  });

  it("tasks: resolveTaskRefs makes full ids and names what is missing", async () => {
    const root = await mkdtemp(join(tmpdir(), "bench-refs-"));
    try {
      const g = (...a: string[]) => execa("git", a, { cwd: root });
      await g("init", "-q", "-b", "main");
      await g("config", "user.name", "t");
      await g("config", "user.email", "t@example.com");
      await writeFile(join(root, "x.js"), "x");
      await g("add", "-A");
      await g("commit", "-q", "-m", "one");
      const full = (await g("rev-parse", "HEAD")).stdout;
      const base = { name: "t1", dir: "", prompt: "p", check: "c", timeout_s: 1 };
      await writeFile(join(root, "y.js"), "y");
      await g("add", "-A");
      await g("commit", "-q", "-m", "two");
      const two = (await g("rev-parse", "HEAD")).stdout;
      const [ok] = await resolveTaskRefs(root, [{ ...base, base: full, hidden: { from: "main", paths: ["y.js"] } }]);
      expect(ok).toMatchObject({ base: full, hidden: { from: two, paths: ["y.js"] } });
      await expect(resolveTaskRefs(root, [{ ...base, hidden: { from: "main", paths: ["y.js"] } }])).rejects.toThrow("task t1: a task with hidden files needs a base");
      await expect(resolveTaskRefs(root, [{ ...base, base: "main", hidden: { from: full, paths: ["x.js"] } }])).rejects.toThrow(
        `task t1: hidden.from ${full.slice(0, 7)} is already in base's history, so the agent could read the hidden files; set base to a commit before it`,
      );
      await expect(resolveTaskRefs(root, [{ ...base, base: "main", hidden: { from: "main", paths: ["y.js"] } }])).rejects.toThrow(/already in base's history/);
      await expect(resolveTaskRefs(root, [{ ...base, base: "nope" }])).rejects.toThrow('task t1: base "nope" is not a commit in this repository');
      await expect(resolveTaskRefs(root, [{ ...base, base: full, hidden: { from: "nope", paths: ["x.js"] } }])).rejects.toThrow('task t1: hidden.from "nope" is not a commit in this repository');
      await expect(resolveTaskRefs(root, [{ ...base, base: full, hidden: { from: "HEAD", paths: ["z.js"] } }])).rejects.toThrow(`task t1: hidden path "z.js" does not exist at ${two.slice(0, 7)}`);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
