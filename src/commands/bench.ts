import { rmSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import { parse } from "yaml";
import { exportDiffs, renderReport, summarize } from "../bench/report.js";
import { badName, runOne, type BenchResult } from "../bench/runner.js";
import { loadTasks, resolveTaskRefs } from "../bench/tasks.js";
import { missingKeys, unattendedLoginLines } from "../config/auth.js";
import { ConfigError } from "../config/load.js";
import { configIssues, configSchema, type Config } from "../config/schema.js";
import { DIR } from "../constants.js";
import { ensureExcludes, headCommit, listChanges, sweepBenchWorktrees, uncommittedChanges } from "../git/git.js";
import type { LoopOptions } from "../loop/orchestrator.js";
import { acquireLock, newRunId } from "../run/store.js";
import { writeAtomic } from "../util/fs.js";
import { UserError, guard, withInterrupt } from "./common.js";

export type BenchOptions = { config: string[]; solo?: string[]; repeat: number; exportDiffs?: string };
/** `agentsFor` is for tests: fresh scripted agents for each run. */
export type BenchDeps = { agentsFor?: () => LoopOptions["agents"] };

/** The config a bench arm's file holds; one that can't be read or is invalid stops the bench before anything starts. */
async function readArm(file: string): Promise<Config> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    throw new UserError(`can't read config ${file}: ${(e as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : (e as Error).message}`);
  }
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    throw new ConfigError(`${file} is not valid YAML: ${(e as Error).message}`);
  }
  const parsed = configSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new ConfigError(`invalid config ${file}:\n${configIssues(parsed.error).map((i) => `${i.path || "(root)"}: ${i.message}`).join("\n")}`);
  }
  return parsed.data;
}

/** The lock file a running bench holds; the single exit listener removes it, and a bench between runs holds none. */
let heldLock: string | null = null;
let exitHooked = false;
export function dropLock(): void {
  if (heldLock) rmSync(heldLock, { force: true });
}

export async function benchCommand(root: string, tasksDir: string, opts: BenchOptions, deps: BenchDeps = {}): Promise<number> {
  return guard(async () => {
    const soloOpt = opts.solo ?? [];
    if (opts.config.length + soloOpt.length === 0) throw new UserError("bench needs at least one --config <file> or --solo <file>");
    const configFiles = opts.config.map((c) => resolve(c));
    const configNames = configFiles.map((f) => basename(f, extname(f)));
    const dupConfig = configNames.find((n, i) => configNames.indexOf(n) !== i);
    if (dupConfig) throw new UserError(`two configs are both named "${dupConfig}"; a config is named after its file without the extension, so rename one`);
    const arms = [
      ...configFiles.map((file, i) => ({ file, name: configNames[i]!, mode: "loop" as const })),
      ...soloOpt.map((c) => resolve(c)).map((file) => ({ file, name: `solo-${basename(file, extname(file))}`, mode: "solo" as const })),
    ];
    const names = arms.map((a) => a.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) throw new UserError(`two arms are both named "${dup}"; an arm is named after its file without the extension (a solo arm gets "solo-" in front), so rename one`);
    const exportDir = opts.exportDiffs ? resolve(opts.exportDiffs) : undefined;
    if (exportDir && (await readdir(exportDir).catch(() => [])).length > 0) {
      throw new UserError(`${opts.exportDiffs} is not empty; give --export-diffs a new or empty folder so old diffs don't mix with these`);
    }
    const armConfigs = await Promise.all(arms.map((a) => readArm(a.file)));
    const cleanNeeded = armConfigs.some((c) => c.git.require_clean);
    // an unattended run: say which roles run on a login, and stop before anything starts on a missing key or a refused login
    const refusals: string[] = [];
    const loginNotes: string[] = [];
    arms.forEach((a, i) => {
      const c = armConfigs[i]!;
      const login = unattendedLoginLines(c, a.mode === "solo" ? ["implementer"] : undefined);
      for (const l of login.lines) {
        if (login.refuse) refusals.push(`${a.name}: ${l}`);
        else loginNotes.push(`${a.name}: ${l}`);
      }
      for (const l of missingKeys(c, a.mode === "solo" ? ["implementer"] : undefined)) refusals.push(`${a.name}: ${l}`);
    });
    if (refusals.length) throw new UserError(refusals.join("\n"));
    const loaded = await loadTasks(resolve(tasksDir)).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw new UserError(`no such tasks folder: ${tasksDir}`);
      throw e;
    });
    if (loaded.length === 0) throw new UserError(`no tasks in ${tasksDir}: each task is a folder with a task.yaml`);

    const head = await headCommit(root);
    if (!head) throw new UserError("bench needs a commit to test; make one first");
    console.log(`Bench tests the last commit (HEAD ${head.slice(0, 7)}) unless a task names its own base; uncommitted changes are not included.`);
    for (const n of loginNotes) console.error(n);
    const changed = cleanNeeded ? await uncommittedChanges(root) : [];
    if (changed.length) {
      throw new UserError(`the working tree has uncommitted changes (${listChanges(changed)}); commit or stash them, or set git.require_clean to false in the configs`);
    }

    const tasks = await resolveTaskRefs(root, loaded).catch((e: Error) => {
      throw new UserError(e.message);
    });

    const bad = [...names.map((n) => `config ${n}`), ...tasks.map((t) => `task ${t.name}`)].filter((l) => badName(l.slice(l.indexOf(" ") + 1)));
    if (bad.length) throw new UserError(`these names may not contain "/", "\\" or "..": ${bad.map((b) => JSON.stringify(b)).join(", ")}`);

    await ensureExcludes(root);
    const id = newRunId();
    const release = await acquireLock(root, id);
    // a second Ctrl-C exits without running finally blocks, and the lock must not outlive the process
    heldLock = join(root, DIR, "lock");
    if (!exitHooked) {
      exitHooked = true;
      process.on("exit", dropLock);
    }
    try {
      await sweepBenchWorktrees(root);
      const benchDir = join(root, DIR, "bench", id);
      await mkdir(benchDir, { recursive: true });
      const results: BenchResult[] = [];
      const save = async (finished: boolean) => {
        await writeAtomic(join(benchDir, "results.json"), JSON.stringify({ id, head, configs: names, repeat: opts.repeat, finished, summary: summarize(results), results }, null, 2) + "\n");
        await writeAtomic(join(benchDir, "report.md"), renderReport(summarize(results), results));
      };
      await save(false);
      const aborted = await withInterrupt(async (signal) => {
        for (const task of tasks) {
          for (const arm of arms) {
            for (let repeat = 1; repeat <= opts.repeat; repeat++) {
              if (signal.aborted) return true;
              const agents = deps.agentsFor?.();
              const r = await runOne(root, benchDir, arm.file, task, repeat, { signal, mode: arm.mode, ...(agents ? { agents } : {}) });
              if (signal.aborted) return true; // cut short: not a result
              results.push(r);
              console.log(`${r.config} / ${r.task} / ${repeat}: ${r.blocked ? `blocked (${r.blocked.split("\n")[0]})` : r.passed ? "passed" : "failed"}`);
              await save(false);
            }
          }
        }
        return false;
      });
      await save(!aborted);
      if (exportDir) {
        for (const m of await exportDiffs(results, exportDir)) console.error(`no diff saved for ${m.task} / ${m.arm} / ${m.repeat}: ${m.reason}`);
      }
      console.log(renderReport(summarize(results), results));
      console.log(`Saved to ${join(DIR, "bench", id)}/ (results.json, report.md)`);
      if (exportDir) console.log(`Passing diffs are in ${opts.exportDiffs}, lettered per task; key.json there says which arm wrote which, so read the diffs before you open it.`);
      if (aborted) console.error("Interrupted: results so far are saved.");
      return aborted ? 1 : 0;
    } finally {
      heldLock = null;
      await release();
    }
  });
}
