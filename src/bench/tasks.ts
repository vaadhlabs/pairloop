import { readdir, readFile } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { execa } from "execa";
import { parse } from "yaml";

export type BenchTask = {
  name: string;
  dir: string;
  prompt: string;
  check: string;
  timeout_s: number;
  /** The commit the task starts from; HEAD when absent. */
  base?: string;
  /** Files withheld from the run and put back, as they are at `from`, before the check. */
  hidden?: { from: string; paths: string[] };
};

export const DEFAULT_TASK_TIMEOUT_S = 900;

/** One task per subfolder of `dir` that holds a task.yaml; folders without one are skipped. */
export async function loadTasks(dir: string): Promise<BenchTask[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const tasks: BenchTask[] = [];
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (!e.isDirectory()) continue;
    const taskDir = join(dir, e.name);
    let text: string;
    try {
      text = await readFile(join(taskDir, "task.yaml"), "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    let raw: unknown;
    try {
      raw = parse(text);
    } catch (err) {
      throw new Error(`task ${e.name}: task.yaml is not valid YAML: ${(err as Error).message}`);
    }
    const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const text1 = (k: string): string => {
      const v = o[k];
      if (typeof v !== "string" || v.trim() === "") throw new Error(`task ${e.name}: task.yaml needs a non-empty \`${k}\``);
      return v;
    };
    const prompt = text1("prompt");
    const check = text1("check");
    const t = o["timeout_s"];
    if (t !== undefined && (typeof t !== "number" || !Number.isFinite(t) || t <= 0)) {
      throw new Error(`task ${e.name}: timeout_s must be a positive number`);
    }
    const task: BenchTask = { name: e.name, dir: taskDir, prompt, check, timeout_s: t ?? DEFAULT_TASK_TIMEOUT_S };
    const base = o["base"];
    if (base !== undefined) {
      if (typeof base !== "string" || base.trim() === "" || base.startsWith("-")) throw new Error(`task ${e.name}: base must be a commit, tag or branch name`);
      task.base = base;
    }
    const hidden = o["hidden"];
    if (hidden !== undefined) {
      const h = (hidden && typeof hidden === "object" ? hidden : {}) as Record<string, unknown>;
      const from = h["from"];
      const paths = h["paths"];
      if (typeof from !== "string" || from.trim() === "" || from.startsWith("-")) throw new Error(`task ${e.name}: hidden needs a \`from\` commit`);
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== "string" || p.trim() === "")) {
        throw new Error(`task ${e.name}: hidden needs a non-empty list of \`paths\``);
      }
      for (const p of paths as string[]) {
        const rel = normalize(p);
        if (isAbsolute(p) || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || p.split(/[\\/]/).includes("..")) {
          throw new Error(`task ${e.name}: hidden paths must be inside the repository`);
        }
      }
      task.hidden = { from, paths: paths as string[] };
    }
    tasks.push(task);
  }
  return tasks;
}

async function commitOf(root: string, ref: string): Promise<string | null> {
  try {
    return (await execa("git", ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], { cwd: root })).stdout.trim();
  } catch {
    return null;
  }
}

/**
 * Replaces each task's `base` and `hidden.from` with full commit ids, and checks that every hidden path is a file at
 * `hidden.from`. Throws on the first task that names something this repository doesn't have; nothing is made yet.
 */
export async function resolveTaskRefs(root: string, tasks: BenchTask[]): Promise<BenchTask[]> {
  const out: BenchTask[] = [];
  for (const t of tasks) {
    const next: BenchTask = { ...t };
    if (t.base !== undefined) {
      const id = await commitOf(root, t.base);
      if (!id) throw new Error(`task ${t.name}: base "${t.base}" is not a commit in this repository`);
      next.base = id;
    }
    if (t.hidden) {
      if (t.base === undefined) throw new Error(`task ${t.name}: a task with hidden files needs a base`);
      const from = await commitOf(root, t.hidden.from);
      if (!from) throw new Error(`task ${t.name}: hidden.from "${t.hidden.from}" is not a commit in this repository`);
      if (await execa("git", ["merge-base", "--is-ancestor", from, next.base!], { cwd: root, reject: false }).then((r) => r.exitCode === 0)) {
        throw new Error(`task ${t.name}: hidden.from ${from.slice(0, 7)} is already in base's history, so the agent could read the hidden files; set base to a commit before it`);
      }
      for (const p of t.hidden.paths) {
        const kind = await execa("git", ["cat-file", "-t", `${from}:${p}`], { cwd: root }).then((r) => r.stdout.trim(), () => "");
        if (kind !== "blob") throw new Error(`task ${t.name}: hidden path "${p}" does not exist at ${from.slice(0, 7)}`);
      }
      next.hidden = { from, paths: t.hidden.paths };
    }
    out.push(next);
  }
  return out;
}
