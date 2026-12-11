import { isAllowedCheck } from "../steps/verify.js";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Document, isMap } from "yaml";
import { DEFAULTS } from "../config/schema.js";
import { DIR, NAME } from "../constants.js";
import { refuseOldDir } from "./common.js";
import { detectAgents, detectEndpoints, endpointBase, probeEndpoint, suggest, type Endpoint } from "../detect/detect.js";
import { ensureExcludes, ignoredAmong, ignoredByGitignore, isRepo, assertTopLevel, repoTopLevel } from "../git/git.js";
import type { Workspace } from "../workspace/file.js";
import { STARTER_RULES, RULE_NAMES } from "../rules/templates.js";
import { workspaceArg } from "../util/shell.js";

const exists = (p: string) => readFile(p).then(() => true, () => false);

/** npm init's default test script, which only fails. */
const NPM_PLACEHOLDER = /^echo "Error: no test specified" && exit 1$/;

async function detectTestCommand(root: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
    const test = pkg.scripts?.test;
    if (typeof test === "string" && test.trim() && !NPM_PLACEHOLDER.test(test.trim())) return "npm test";
  } catch {
    // no usable package.json
  }
  if ((await exists(join(root, "pyproject.toml"))) || (await exists(join(root, "pytest.ini")))) return "pytest";
  if (await exists(join(root, "go.mod"))) return "go test ./...";
  if (await exists(join(root, "Cargo.toml"))) return "cargo test";
  return null;
}

/** Dependency folders a worktree run links from the project when they are ignored and present at its top. */
const DEP_FOLDERS = ["node_modules", ".venv", "venv", "vendor"];

/** The dependency folders at `root` that git ignores, for `worktree.link`: a worktree run's tests need them. */
async function detectLinks(root: string): Promise<string[]> {
  const present: string[] = [];
  for (const d of DEP_FOLDERS) if (await stat(join(root, d)).then((s) => s.isDirectory(), () => false)) present.push(d);
  if (!present.length) return [];
  const { ignored } = await ignoredAmong(root, present);
  return present.filter((d) => ignored.has(d));
}

/** Install commands by lockfile, in the order they are looked for. */
const SETUPS: ReadonlyArray<[string, string]> = [
  ["package-lock.json", "npm ci"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["uv.lock", "uv sync"],
  ["requirements.txt", "pip install -r requirements.txt"],
];

/** A `worktree.setup` for the first lockfile found, suggested in a comment only: setup is slow and linking usually does. */
async function detectSetup(root: string): Promise<string | null> {
  for (const [file, cmd] of SETUPS) if (await exists(join(root, file))) return cmd;
  return null;
}

const strip = (r: Record<string, unknown>) => {
  const { timeout_s: _t, ...rest } = r;
  return rest;
};

export type Detectors = {
  agents?: () => Promise<string[]>;
  endpoints?: () => Promise<Endpoint[]>;
  testCommand?: (root: string) => Promise<string | null>;
};

/** What `verify.allow` gets for a detected test command: the whole command, so `npm run test:unit` and `python -m pytest` stay as they are. */
export function testPrefix(command: string): string {
  return command.trim().split(/\s+/).join(" ");
}

async function configText(root: string | null, d: Detectors): Promise<string> {
  const s = suggest(await (d.agents ?? detectAgents)(), await (d.endpoints ?? detectEndpoints)());
  // a workspace has no test command of its own: each member's repo brings its own
  const testCmd = root === null ? null : await (d.testCommand ?? detectTestCommand)(root);
  // a workspace run always works in worktrees, and links per member, so only a single repo gets this section
  const links = root === null ? [] : await detectLinks(root);
  const setup = root === null ? null : await detectSetup(root);
  const roles = s.config.roles;
  const prefix = testCmd ? testPrefix(testCmd) : "";
  // a reviewer's check that reruns the tests must be allowed to run
  // a command that chains things can never match an allow entry, so it adds nothing
  const defaults = [...DEFAULTS.verify.allow];
  const allow = prefix && isAllowedCheck(prefix, [prefix]) && !isAllowedCheck(prefix, defaults) ? [...defaults, prefix] : null;
  const doc = new Document({
    version: 1,
    roles: {
      planner: strip(roles.planner),
      implementer: strip(roles.implementer),
      reviewer: strip(roles.reviewer),
      escalation: roles.escalation === "none" ? "none" : strip(roles.escalation),
    },
    tests: { command: testCmd },
    ...(allow ? { verify: { allow } } : {}),
    ...(root === null ? {} : { worktree: { default: true, ...(links.length ? { link: links } : {}) } }),
  });
  const rolesNode = doc.get("roles", true);
  if (isMap(rolesNode)) {
    for (const pair of rolesNode.items) {
      const key = String((pair.key as { value?: unknown }).value ?? pair.key) as keyof typeof s.notes;
      (pair.key as { commentBefore?: string }).commentBefore = ` ${s.notes[key]}`;
    }
  }
  const testsNode = doc.get("tests", true);
  if (isMap(testsNode)) {
    (testsNode.items[0]!.key as { commentBefore?: string }).commentBefore = testCmd
      ? ` detected from the project`
      : root === null
        ? ` each member repo's own tests.command is used; set one here to run the same command in every member`
        : ` no test setup found; set this to the command that runs your tests`;
  }
  const worktreeNode = doc.get("worktree", true);
  if (isMap(worktreeNode)) {
    (worktreeNode.items[0]!.key as { commentBefore?: string }).commentBefore =
      ` runs work in a worktree, so your own files stay free; ${NAME} run --here works in place for one run`;
    if (links.length) {
      (worktreeNode.items[1]!.key as { commentBefore?: string }).commentBefore = " ignored folders the tests need, linked into each worktree";
    }
    if (setup) {
      worktreeNode.comment = ` linking is usually enough; to install in each new worktree instead (slower), uncomment:\n setup: ${setup}`;
    }
  }
  return String(doc);
}

/**
 * Writes the starter config and rules into `dir` (shown as `label` in messages), keeping what is there.
 * `testRoot` is where a test command is detected; null for a workspace.
 */
async function writeStarter(dir: string, label: string, testRoot: string | null, opts: { detectors?: Detectors; endpoint?: string }): Promise<void> {
  let detectors = opts.detectors ?? {};
  if (opts.endpoint !== undefined) {
    if (await exists(join(dir, "config.yaml"))) {
      console.log(`${label}/config.yaml exists, so --endpoint wasn't used; remove it to write a new one, or set the roles' endpoint and model by hand`);
    } else {
      const base = endpointBase(opts.endpoint);
      const named = await probeEndpoint(base, 3000);
      if (!named) throw new Error(`no OpenAI-style model list at ${base}/models; is the server running?`);
      // the named server comes first, so it is the one the endpoint roles use
      const rest = detectors.endpoints ?? (() => detectEndpoints());
      detectors = { ...detectors, endpoints: async () => [named, ...(await rest()).filter((e) => e.url !== named.url)] };
    }
  }

  const write = async (rel: string, text: () => Promise<string> | string) => {
    const file = join(dir, rel);
    if (await exists(file)) {
      console.log(`kept ${label}/${rel} (exists)`);
      return;
    }
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, await text(), { flag: "wx" });
    console.log(`wrote ${label}/${rel}`);
  };

  await write("config.yaml", () => configText(testRoot, detectors));
  for (const name of RULE_NAMES) await write(`rules/${name}.md`, () => STARTER_RULES[name]);
}

export async function initCommand(root: string, opts: { detectors?: Detectors; endpoint?: string } = {}): Promise<void> {
  if (!(await isRepo(root))) throw new Error(`${root} is not a git repository; run git init first`);
  await assertTopLevel(root);
  await refuseOldDir(root);
  await writeStarter(join(root, DIR), DIR, root, opts);
  if (await writeStateIgnore(join(root, DIR))) console.log(`wrote ${DIR}/.gitignore`);
  await ensureExcludes(root);
  await sharingNote(root, DIR, DIR);
  console.log(nextLine());
}

/** What to do after init: check the tools, then run; or set an editor up to call pairloop. */
export function nextLine(workspace?: string): string {
  const ws = workspaceArg(workspace);
  return `Next: ${NAME} doctor${ws} checks each tool; then ${NAME}${ws} "what you want built". From Cursor or Claude Code: ${NAME} install cursor (or claude).`;
}

/**
 * `init --workspace`: the workspace's starter config and rules in its state folder, nothing in the member repos.
 * `.pairloop/.gitignore` beside the workspace file ignores the state folder's run state, so when the workspace
 * folder is in a git repo its config and rules can be committed there.
 */
export async function initWorkspaceCommand(ws: Pick<Workspace, "folder" | "stem" | "stateDir"> & { file?: string }, opts: { detectors?: Detectors; endpoint?: string } = {}): Promise<void> {
  await refuseOldDir(ws.folder, `ws-${ws.stem}`);
  const label = `${DIR}/ws-${ws.stem}`;
  await writeStarter(ws.stateDir, label, null, opts);
  if (await writeStateIgnore(join(ws.folder, DIR))) console.log(`wrote ${DIR}/.gitignore`);
  const top = await repoTopLevel(ws.folder);
  if (top !== null) await sharingNote(top, relative(top, ws.stateDir), label);
  console.log(nextLine(ws.file));
}

/**
 * Run state, as `.pairloop/.gitignore` ignores it: everything a run, the queue or bench leaves, in a single-repo
 * project and in a workspace's state folders. Config and rules are left out, so a team shares them through git.
 */
export const STATE_IGNORE = `# ${NAME}'s run state; config.yaml and rules/ are meant to be committed
/runs/
/lock
/locks/
/worktrees/
/bench/
/queue/
/ws-*/runs/
/ws-*/locks/
/ws-*/worktrees/
/ws-*/queue/
`;

/** Writes `<dir>/.gitignore` (dir is a `.pairloop` folder) with STATE_IGNORE unless one is there. True when it wrote. */
export async function writeStateIgnore(dir: string): Promise<boolean> {
  await mkdir(dir, { recursive: true });
  return writeFile(join(dir, ".gitignore"), STATE_IGNORE, { flag: "wx" }).then(
    () => true,
    (e: NodeJS.ErrnoException) => {
      if (e.code === "EEXIST") return false;
      throw e;
    },
  );
}

/** Said when a project's .gitignore ignores all of `.pairloop` (as init wrote it before 0.1.2). */
export const ALL_IGNORED_NOTE = `your .gitignore ignores all of ${DIR}/, so config and rules aren't shared; remove that line to share them`;

/**
 * The note for a `.gitignore` in `top` that ignores all of `.pairloop` (`state` is the state folder relative to
 * `top`), or null when config and rules can be committed.
 */
export async function sharingProblem(top: string, state: string): Promise<string | null> {
  return (await ignoredByGitignore(top, join(state, "config.yaml"))) ? ALL_IGNORED_NOTE : null;
}

/** After init: what to commit so the team gets the same setup, or why that can't happen yet. */
async function sharingNote(top: string, state: string, label: string): Promise<void> {
  const problem = await sharingProblem(top, state);
  console.log(problem ?? `commit ${label}/config.yaml and ${label}/rules/ so your team gets the same setup`);
}
