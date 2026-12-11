import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";

export type BenchTask = { name: string; dir: string; prompt: string; check: string; timeout_s: number };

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
    tasks.push({ name: e.name, dir: taskDir, prompt, check, timeout_s: t ?? DEFAULT_TASK_TIMEOUT_S });
  }
  return tasks;
}
