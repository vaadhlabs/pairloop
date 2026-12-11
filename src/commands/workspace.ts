import { mkdir, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";
import { currentBranch, isClean, repoTopLevel } from "../git/git.js";
import { findWorkspace, readWorkspace, workspaceFromText, WORKSPACE_EXT } from "../workspace/file.js";
import { initWorkspaceCommand, type Detectors } from "./init.js";
import { UserError } from "./common.js";
import { personalRulesDir } from "../rules/personal.js";
import { RULE_NAMES } from "../rules/templates.js";
import { DIR } from "../constants.js";

/** "has files" when shared.md or a role file is there; an unreadable folder says so rather than reading as empty. */
async function ruleState(dir: string): Promise<string> {
  try {
    const names = await readdir(dir);
    return RULE_NAMES.some((n) => names.includes(`${n}.md`)) ? "has files" : "empty";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "empty" : `unreadable (${code ?? "error"})`;
  }
}

/** `workspace new <name> <repo>...`: a `.code-workspace` any editor opens, plus the starter config and rules in its state folder. */
export async function workspaceNewCommand(cwd: string, name: string, repos: string[], opts: { detectors?: Detectors } = {}): Promise<void> {
  if (name === "" || /[\\/]/.test(name) || name === "." || name === ".." || name.endsWith(WORKSPACE_EXT)) {
    throw new UserError(`"${name}" can't be a workspace name: it must be a plain name, without slashes or ${WORKSPACE_EXT}`);
  }
  if (repos.length === 0) throw new UserError("give at least one repo folder: pairloop workspace new <name> <repo>...");
  const folder = await realpath(cwd);
  const file = join(folder, `${name}${WORKSPACE_EXT}`);
  const rels: string[] = [];
  for (const r of repos) {
    const abs = resolve(folder, r);
    const real = await realpath(abs).catch(() => null);
    if (real === null) throw new UserError(`${r} is not a folder`);
    if ((await repoTopLevel(real)) !== real) throw new UserError(`${r} is not the top level of a git repository`);
    rels.push(relative(folder, real) || ".");
  }
  const body = `${JSON.stringify({ folders: rels.map((path) => ({ path })), settings: {} }, null, "\t")}\n`;
  // refuse a workspace that wouldn't read back before anything is written, so a retry isn't blocked by a stray file
  await workspaceFromText(file, body);
  try {
    await writeFile(file, body, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new UserError(`${basename(file)} already exists; pick another name or remove it`);
    throw e;
  }
  console.log(`wrote ${basename(file)}`);
  const ws = await readWorkspace(file);
  await mkdir(ws.stateDir, { recursive: true });
  await initWorkspaceCommand(ws, opts.detectors ? { detectors: opts.detectors } : {});
}

/** `workspace show [file]`: the file, the state folder, one line per member, one line per rule level, then the notes. */
export async function workspaceShowCommand(cwd: string, fileArg?: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = fileArg ?? (await findWorkspace(cwd));
  if (!file) throw new UserError("no workspace file: pass one, or run this in a folder (outside a git repo) that holds a single .code-workspace file");
  const ws = await readWorkspace(resolve(cwd, file));
  console.log(`workspace  ${ws.file}`);
  console.log(`state      ${ws.stateDir}`);
  for (const m of ws.members) {
    const ref = await currentBranch(m.repo);
    const branch = ref ? ref.replace(/^refs\/heads\//, "") : "(detached)";
    console.log(`${m.name}  ${m.repo}  ${branch}  ${(await isClean(m.repo)) ? "clean" : "changed"}`);
  }
  const level = async (label: string, dir: string): Promise<void> =>
    console.log(`rules ${label}  ${dir}  ${await ruleState(dir)}`);
  await level("personal", personalRulesDir(env));
  await level("workspace", join(ws.stateDir, "rules"));
  for (const m of ws.members) await level(m.name, join(m.repo, DIR, "rules"));
  for (const n of ws.notes) console.log(n);
}
