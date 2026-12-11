import { isAllowedCheck } from "../steps/verify.js";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { Document, isMap } from "yaml";
import { DEFAULTS } from "../config/schema.js";
import { DIR } from "../constants.js";
import { refuseOldDir } from "./common.js";
import { detectAgents, detectEndpoints, endpointBase, probeEndpoint, suggest, type Endpoint } from "../detect/detect.js";
import { ensureExcludes, isRepo, assertTopLevel, repoTopLevel } from "../git/git.js";
import type { Workspace } from "../workspace/file.js";
import { shellPath } from "../util/shell.js";
import { STARTER_RULES, RULE_NAMES } from "../rules/templates.js";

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
  await ensureExcludes(root);
  if (await ignoreDir(root)) ignoredNote(".gitignore");
}

/**
 * `init --workspace`: the workspace's starter config and rules in its state folder, nothing in the member repos.
 * When the workspace folder is inside a git repo, that repo ignores `.pairloop/` the way single-repo init makes it.
 */
export async function initWorkspaceCommand(ws: Pick<Workspace, "folder" | "stem" | "stateDir">, opts: { detectors?: Detectors; endpoint?: string } = {}): Promise<void> {
  await refuseOldDir(ws.folder, `ws-${ws.stem}`);
  await writeStarter(ws.stateDir, `${DIR}/ws-${ws.stem}`, null, opts);
  const top = await repoTopLevel(ws.folder);
  if (top !== null && (await ignoreDir(top))) ignoredNote(relative(ws.folder, join(top, ".gitignore")) || ".gitignore");
}

/** Says init changed .gitignore, and how to commit it: until it is committed a run sees a changed tree. */
function ignoredNote(file: string): void {
  console.log(`added ${DIR}/ to .gitignore`);
  console.log(`commit it when you're ready: git add ${shellPath(file)} && git commit -m "Ignore ${DIR}"`);
}

/** Adds `.pairloop/` to the project's .gitignore unless a line there already ignores it. True when it wrote. */
export async function ignoreDir(root: string): Promise<boolean> {
  const file = join(root, ".gitignore");
  const text = await readFile(file, "utf8").catch(() => "");
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if ([DIR, `${DIR}/`, `/${DIR}`, `/${DIR}/`].some((l) => lines.includes(l))) return false;
  const lead = text === "" || text.endsWith("\n") ? "" : "\n";
  await writeFile(file, `${text}${lead}${DIR}/\n`);
  return true;
}
