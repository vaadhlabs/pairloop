import { isAllowedCheck } from "../steps/verify.js";
import { mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Document, isMap } from "yaml";
import { DEFAULTS } from "../config/schema.js";
import { DIR, NAME } from "../constants.js";
import { refuseOldDir } from "./common.js";
import { detectAgents, detectEndpoints, endpointBase, probeEndpoint, suggest, type Endpoint } from "../detect/detect.js";
import { ensureExcludes, ignoredAmong, ignoreSource, isRepo, assertTopLevel, realish, repoTopLevel } from "../git/git.js";
import type { Workspace } from "../workspace/file.js";
import { STARTER_RULES, RULE_NAMES } from "../rules/templates.js";
import { workspaceArg } from "../util/shell.js";
import { loadProfile, type Profile } from "../config/profile.js";
import { personalConfigDir } from "../rules/personal.js";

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

const isDir = (p: string) => stat(p).then((s) => s.isDirectory(), () => false);

/** The dependency folders at `root` that git ignores and that are there. */
async function ignoredDepFolders(root: string): Promise<string[]> {
  const present: string[] = [];
  for (const d of DEP_FOLDERS) if (await isDir(join(root, d))) present.push(d);
  if (!present.length) return [];
  const { ignored } = await ignoredAmong(root, present);
  return present.filter((d) => ignored.has(d));
}

/** True when `p` is `base` or lies below it. */
const within = (base: string, p: string) => {
  const rel = relative(base, p);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** `root`'s real path, so paths read from links and install records compare with it. */
const real = (p: string) => realpath(p).catch(() => p);

/**
 * True when `root` is a JS workspace: its node_modules then holds links back to the project's own packages, and a
 * worktree that linked it would run the project's original code. Known by package.json `workspaces`,
 * pnpm-workspace.yaml or lerna.json `packages`, or by a package in node_modules that is a link into the project.
 */
async function jsWorkspace(root: string): Promise<boolean> {
  try {
    const pkg = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { workspaces?: unknown };
    const w = pkg.workspaces;
    if ((Array.isArray(w) && w.length) || (w && typeof w === "object" && Array.isArray((w as { packages?: unknown }).packages))) return true;
  } catch {
    // no usable package.json
  }
  if (await exists(join(root, "pnpm-workspace.yaml"))) return true;
  try {
    const lerna = JSON.parse(await readFile(join(root, "lerna.json"), "utf8")) as { packages?: unknown; useWorkspaces?: unknown };
    if (Array.isArray(lerna.packages) || lerna.useWorkspaces === true) return true;
  } catch {
    // no usable lerna.json
  }
  const top = await real(root);
  const modules = join(top, "node_modules");
  const linksInside = async (dir: string, depth: number): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) {
        const to = await realpath(p).catch(() => null);
        if (to && within(top, to) && !within(modules, to)) return true;
      } else if (depth === 0 && e.isDirectory() && e.name.startsWith("@") && (await linksInside(p, 1))) return true;
    }
    return false;
  };
  return linksInside(modules, 0);
}

/** The install a JS workspace's worktree runs, from the lockfile there; without one, the workspace's own tool. */
async function jsInstall(root: string): Promise<string> {
  if (await exists(join(root, "pnpm-lock.yaml"))) return "pnpm install --frozen-lockfile";
  if (await exists(join(root, "yarn.lock"))) return "yarn install --frozen-lockfile";
  if (await exists(join(root, "package-lock.json"))) return "npm ci";
  return (await exists(join(root, "pnpm-workspace.yaml"))) ? "pnpm install" : "npm install";
}

/** The site-packages folders of the virtual environment at `venv`. */
async function sitePackages(venv: string): Promise<string[]> {
  const found: string[] = [];
  for (const lib of ["lib", "lib64"]) {
    for (const py of await readdir(join(venv, lib)).catch(() => [] as string[])) {
      if (py.startsWith("python") && (await isDir(join(venv, lib, py, "site-packages")))) found.push(join(venv, lib, py, "site-packages"));
    }
  }
  if (await isDir(join(venv, "Lib", "site-packages"))) found.push(join(venv, "Lib", "site-packages"));
  return found;
}

/**
 * True when the virtual environment at `root/venv` holds an editable install of the project: a `.pth` line or an
 * `__editable__` file naming a folder of the project, or a `direct_url.json` marked editable whose URL is in the
 * project. A worktree that linked it would import the project's original code.
 */
async function editableVenv(root: string, venv: string): Promise<boolean> {
  const top = await real(root);
  const env = await real(join(root, venv));
  const intoProject = async (p: string) => {
    const at = await realish(p);
    return within(top, at) && !within(env, at);
  };
  for (const site of await sitePackages(join(root, venv))) {
    for (const name of await readdir(site).catch(() => [] as string[])) {
      const file = join(site, name);
      if (name.endsWith(".pth") || name.startsWith("__editable__")) {
        const text = await readFile(file, "utf8").catch(() => "");
        if (name.startsWith("__editable__") && (text.includes(top) || text.includes(root))) return true;
        if (name.endsWith(".pth")) {
          for (const line of text.split(/\r?\n/).map((l) => l.trim())) {
            if (line && !line.startsWith("#") && !line.startsWith("import ") && (await intoProject(isAbsolute(line) ? line : join(site, line)))) return true;
          }
        }
      } else if (name.endsWith(".dist-info")) {
        try {
          const d = JSON.parse(await readFile(join(file, "direct_url.json"), "utf8")) as { url?: unknown; dir_info?: { editable?: unknown } };
          if (d.dir_info?.editable === true && typeof d.url === "string" && d.url.startsWith("file:") && (await intoProject(fileURLToPath(d.url)))) return true;
        } catch {
          // not installed from a folder
        }
      }
    }
  }
  return false;
}

/**
 * What a worktree needs for its tests. `link`: the ignored dependency folders it can share with the project.
 * `setup`: an install every worktree must run, for a folder that can't be shared (a JS workspace's node_modules,
 * a virtual environment with an editable install of the project), with `why` saying so for the config's comment.
 * `suggest`: an install to offer in a comment when everything can be linked. `tests`: the test command to use
 * instead of the detected one, so tests run in the worktree's own environment.
 */
type WorktreePlan = { link: string[]; setup: string | null; why: string[]; suggest: string | null; tests: string | null };

/** Install commands by lockfile, in the order they are looked for, suggested when linking is enough. */
const SETUPS: ReadonlyArray<[string, string]> = [
  ["package-lock.json", "npm ci"],
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["uv.lock", "uv sync"],
  ["requirements.txt", "pip install -r requirements.txt"],
];

async function worktreePlan(root: string, testCmd: string | null): Promise<WorktreePlan> {
  const link: string[] = [];
  const installs: string[] = [];
  const why: string[] = [];
  let tests: string | null = null;
  // one environment is made per worktree, even when the project has both .venv and venv; when both are editable
  // installs, neither can be linked
  let python = false;
  for (const d of await ignoredDepFolders(root)) {
    if (d === "node_modules" && (await jsWorkspace(root))) {
      installs.push(await jsInstall(root));
      why.push("node_modules isn't linked: this is a JS workspace, and its node_modules links back to the project's own packages, so a worktree's tests would run your original code");
    } else if ((d === ".venv" || d === "venv") && (await editableVenv(root, d))) {
      why.push(`${d} isn't linked: it holds an editable install of this project, so a worktree's tests would import your original code`);
      if (python) continue;
      python = true;
      const uv = await exists(join(root, "uv.lock"));
      installs.push(uv ? "uv sync" : `python3 -m venv ${d} && ${d}/bin/pip install -e . pytest`);
      // `pytest`, `pytest <args>`, `python -m pytest <args>`: the worktree's own pytest, with the same args
      const m = testCmd === null ? null : /^(?:pytest|python3? -m pytest)(?:\s+(.*))?$/.exec(testCmd.trim());
      if (m) tests = `${uv ? "uv run pytest" : `${d}/bin/python -m pytest`}${m[1] ? ` ${m[1]}` : ""}`;
    } else link.push(d);
  }
  if (installs.length) return { link, setup: installs.join(" && "), why, suggest: null, tests };
  let suggest: string | null = null;
  for (const [file, cmd] of SETUPS) {
    if (await exists(join(root, file))) {
      suggest = cmd;
      break;
    }
  }
  return { link, setup: null, why, suggest, tests };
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

/** The profile sections `init --profile` carries into the config, besides the roles. */
const PROFILE_SECTIONS = ["sessions", "review", "limits", "unattended", "prices"] as const;

async function configText(root: string | null, d: Detectors, profile: Profile | null = null): Promise<string> {
  const s = suggest(await (d.agents ?? detectAgents)(), await (d.endpoints ?? detectEndpoints)());
  // a workspace has no test command of its own: each member's repo brings its own
  const detected = root === null ? null : await (d.testCommand ?? detectTestCommand)(root);
  // a workspace run always works in worktrees, and links per member, so only a single repo gets this section
  const plan = root === null ? null : await worktreePlan(root, detected);
  const testCmd = plan?.tests ?? detected;
  const profileRaw = (profile?.config ?? {}) as Record<string, unknown>;
  const roles = s.config.roles;
  const prefix = testCmd ? testPrefix(testCmd) : "";
  // a reviewer's check that reruns the tests must be allowed to run
  // a command that chains things can never match an allow entry, so it adds nothing
  const defaults = [...DEFAULTS.verify.allow];
  const allow = prefix && isAllowedCheck(prefix, [prefix]) && !isAllowedCheck(prefix, defaults) ? [...defaults, prefix] : null;
  const doc = new Document({
    version: 1,
    roles: profile
      ? profileRaw.roles
      : {
          planner: strip(roles.planner),
          implementer: strip(roles.implementer),
          reviewer: strip(roles.reviewer),
          escalation: roles.escalation === "none" ? "none" : Array.isArray(roles.escalation) ? roles.escalation.map(strip) : strip(roles.escalation),
        },
    ...Object.fromEntries(PROFILE_SECTIONS.filter((k) => profileRaw[k] !== undefined).map((k) => [k, profileRaw[k]])),
    tests: { command: testCmd },
    ...(allow ? { verify: { allow } } : {}),
    ...(plan === null
      ? {}
      : { worktree: { default: true, ...(plan.link.length ? { link: plan.link } : {}), ...(plan.setup ? { setup: plan.setup } : {}) } }),
  });
  const rolesNode = doc.get("roles", true);
  if (profile) doc.commentBefore = ` from profile ${profile.source}`;
  if (!profile && isMap(rolesNode)) {
    for (const pair of rolesNode.items) {
      const key = String((pair.key as { value?: unknown }).value ?? pair.key) as keyof typeof s.notes;
      (pair.key as { commentBefore?: string }).commentBefore = ` ${s.notes[key]}`;
    }
  }
  const testsNode = doc.get("tests", true);
  if (isMap(testsNode)) {
    (testsNode.items[0]!.key as { commentBefore?: string }).commentBefore = plan?.tests
      ? ` detected from the project, run with the worktree's own environment`
      : testCmd
      ? ` detected from the project`
      : root === null
        ? ` each member repo's own tests.command is used; set one here to run the same command in every member`
        : ` no test setup found; set this to the command that runs your tests`;
  }
  const worktreeNode = doc.get("worktree", true);
  if (isMap(worktreeNode) && plan) {
    const note = (key: string, text: string) => {
      const pair = worktreeNode.items.find((p) => String((p.key as { value?: unknown }).value) === key);
      if (pair) (pair.key as { commentBefore?: string }).commentBefore = text;
    };
    note("default", ` runs work in a worktree, so your own files stay free; ${NAME} run --here works in place for one run`);
    if (plan.link.length) note("link", " ignored folders the tests need, linked into each worktree");
    if (plan.setup) note("setup", `${plan.why.map((w) => ` ${w}`).join("\n")}\n so each worktree installs its own`);
    if (plan.suggest) worktreeNode.comment = ` linking is usually enough; to install in each new worktree instead (slower), uncomment:\n setup: ${plan.suggest}`;
  }
  return String(doc);
}

export type InitOptions = { detectors?: Detectors; endpoint?: string; profile?: string; fetch?: typeof fetch };

/**
 * The profile init starts from: the one named by --profile, else `profile.yaml` in the personal config folder when
 * there is no config yet. Null for neither.
 */
async function chooseProfile(dir: string, opts: InitOptions): Promise<Profile | null> {
  const fetchOpt = opts.fetch ? { fetch: opts.fetch } : {};
  if (opts.profile !== undefined) return loadProfile(opts.profile, fetchOpt);
  if (await exists(join(dir, "config.yaml"))) return null;
  const file = join(personalConfigDir(), "profile.yaml");
  if (!(await exists(file))) return null;
  const profile = await loadProfile(file, fetchOpt);
  console.log(`using your profile from ${profile.source}`);
  return profile;
}

/**
 * Writes the starter config and rules into `dir` (shown as `label` in messages), keeping what is there.
 * `testRoot` is where a test command is detected; null for a workspace.
 */
async function writeStarter(dir: string, label: string, testRoot: string | null, opts: InitOptions): Promise<void> {
  // a profile that can't be read or isn't a valid config stops init before anything is written
  const profile = await chooseProfile(dir, opts);
  let detectors = opts.detectors ?? {};
  if (opts.endpoint !== undefined) {
    if (profile) {
      console.log(`--endpoint wasn't used: ${label}/config.yaml comes from the profile; set the roles' endpoint and model by hand`);
    } else if (await exists(join(dir, "config.yaml"))) {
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

  await write("config.yaml", () => configText(testRoot, detectors, profile));
  for (const name of RULE_NAMES) await write(`rules/${name}.md`, () => STARTER_RULES[name]);
}

export async function initCommand(root: string, opts: InitOptions = {}): Promise<void> {
  if (!(await isRepo(root))) throw new Error(`${root} is not a git repository; run git init first`);
  await assertTopLevel(root);
  await refuseOldDir(root);
  await writeStarter(join(root, DIR), DIR, root, opts);
  if (await writeStateIgnore(join(root, DIR))) console.log(`wrote ${DIR}/.gitignore`);
  await ensureExcludes(root);
  await sharingNote(root, DIR);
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
export async function initWorkspaceCommand(ws: Pick<Workspace, "folder" | "stem" | "stateDir"> & { file?: string }, opts: InitOptions = {}): Promise<void> {
  await refuseOldDir(ws.folder, `ws-${ws.stem}`);
  const label = `${DIR}/ws-${ws.stem}`;
  await writeStarter(ws.stateDir, label, null, opts);
  if (await writeStateIgnore(join(ws.folder, DIR))) console.log(`wrote ${DIR}/.gitignore`);
  const top = await repoTopLevel(ws.folder);
  if (top !== null) await sharingNote(top, relative(top, ws.stateDir), `ws-${ws.stem}/`);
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
/** Said when the repo's own `.git/info/exclude` ignores all of `.pairloop`; pairloop's run-state lines there don't. */
export const EXCLUDED_NOTE = `your .git/info/exclude ignores all of ${DIR}/, so config and rules can't be committed; remove that line to share them`;

/**
 * The note for a `.gitignore` or `.git/info/exclude` in `top` that ignores all of `.pairloop` (`state` is the state
 * folder relative to `top`), or null when config and rules can be committed.
 */
export async function sharingProblem(top: string, state: string): Promise<string | null> {
  const source = await ignoreSource(top, join(state, "config.yaml"));
  return source === "gitignore" ? ALL_IGNORED_NOTE : source === "exclude" ? EXCLUDED_NOTE : null;
}

/** After init: what to commit so the team gets the same setup, or why that can't happen yet. `sub` is `ws-<stem>/` for a workspace. */
async function sharingNote(top: string, state: string, sub = ""): Promise<void> {
  const problem = await sharingProblem(top, state);
  console.log(problem ?? `commit ${DIR}/ (${sub}config.yaml, ${sub}rules/ and .gitignore) so your team gets the same setup`);
}
