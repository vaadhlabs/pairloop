import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";

/**
 * Output that says the tests couldn't run at all, whatever the code does: a missing program (`sh: vitest: command not
 * found`, `spawn vitest ENOENT`, `/usr/bin/env: 'python3': No such file or directory`), a project without its
 * installs (`node_modules missing`), or no test script. A bare `ENOENT` from a test reading a file is left out on
 * purpose: that is the code's business, and may be what the prompt is about.
 */
const ENVIRONMENT: readonly RegExp[] = [
  /^[^\n]*\b(?:sh|bash|zsh|dash|ksh)(?:\.exe)?:[^\n]*\bnot found\b/im,
  /is not recognized as an internal or external command/i,
  /(?:^|\/)env: [^\n]*No such file or directory/m,
  /\bspawn(?:Sync)?\b[^\n]*\bENOENT\b/,
  /^npm (?:ERR!|error) (?:code ENOENT|enoent)\b/m,
  /node_modules missing/,
  /\bMissing script:/i,
  /\bERR_PNPM_NO_SCRIPT\b/,
  /^error Command "[^"]+" not found\.?$/m,
  /Couldn't find a script named/,
];

/** A specifier that names a file of the project's own: relative, absolute, or one of the usual aliases (`@/`, `~/`, `#`). */
const PROJECT_SPECIFIER = /^(?:@\/|~\/|#|\.\.?\/|\/|\\|file:|[A-Za-z]:[\\/])/;

/** `lodash/fp` → `lodash`, `@scope/pkg/sub` → `@scope/pkg`. */
function packageName(spec: string): string {
  const parts = spec.split("/");
  return spec.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0]!;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `name` of each package a workspace pattern (`packages/*`, `apps/web`) points at, from `root`. */
function workspaceNames(root: string, patterns: unknown): string[] {
  if (!Array.isArray(patterns)) return [];
  const out: string[] = [];
  for (const p of patterns) {
    if (typeof p !== "string" || p.startsWith("!")) continue;
    const star = /\/\*\*?$/.test(p);
    const base = join(root, p.replace(/\/\*\*?$/, ""));
    if (/[*?[\]{}]/.test(base.slice(root.length))) continue;
    let dirs = [base];
    if (star) {
      try {
        dirs = readdirSync(base).map((d) => join(base, d));
      } catch {
        dirs = [];
      }
    }
    for (const d of dirs) {
      const name = readJson(join(d, "package.json"))?.name;
      if (typeof name === "string") out.push(name);
    }
  }
  return out;
}

/**
 * The packages a JS project says it needs: what the nearest package.json above `dir` lists in its dependencies
 * (all four kinds), and the names of the workspace packages of any package.json or pnpm-workspace.yaml from `dir` up
 * to the repo's top (the folder holding `.git`).
 */
function declaredPackages(dir: string): Set<string> {
  const names = new Set<string>();
  let nearest = true;
  for (let d = resolve(dir); ; d = dirname(d)) {
    const pkg = readJson(join(d, "package.json"));
    if (pkg) {
      if (nearest) {
        for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          const deps = pkg[k];
          if (deps && typeof deps === "object") for (const n of Object.keys(deps)) names.add(n);
        }
        nearest = false;
      }
      const ws = pkg.workspaces;
      for (const n of workspaceNames(d, Array.isArray(ws) ? ws : (ws as { packages?: unknown } | undefined)?.packages)) names.add(n);
    }
    try {
      const pnpm = parseYaml(readFileSync(join(d, "pnpm-workspace.yaml"), "utf8")) as { packages?: unknown } | null;
      for (const n of workspaceNames(d, pnpm?.packages)) names.add(n);
    } catch {
      /* no pnpm workspace here */
    }
    if (existsSync(join(d, ".git")) || dirname(d) === d) break;
  }
  return names;
}

/**
 * `Cannot find module 'x'` (or `Cannot find package`, as ERR_MODULE_NOT_FOUND words it) for a package the project
 * declares, or a path into node_modules: it isn't installed. A file of the project's own (`./slugify`,
 * `@/lib/slugify`) is a test failure, and so is a package the project doesn't declare: the prompt may be to write or
 * add it, or a test may only print the message.
 */
function packageMissing(output: string, dir: string | undefined): boolean {
  let declared: Set<string> | undefined;
  for (const [, spec] of output.matchAll(/Cannot find (?:module|package) ['"`]([^'"`]+)['"`]/g)) {
    if (/[\\/]node_modules[\\/]/.test(spec!)) return true;
    if (PROJECT_SPECIFIER.test(spec!) || spec!.startsWith("node:") || !dir) continue;
    declared ??= declaredPackages(dir);
    if (declared.has(packageName(spec!))) return true;
  }
  return false;
}

/**
 * Python's `No module named 'x'`: the package isn't installed, unless `x`'s top-level name is the project's own (a
 * folder or `x.py` at the top of `dir` or under `src/`), which a test may be waiting for the change to write.
 */
function pythonModuleMissing(output: string, dir: string | undefined): boolean {
  for (const [, name] of output.matchAll(/\bNo module named ['"]?([A-Za-z_][\w.]*)['"]?/g)) {
    const top = name!.split(".")[0]!;
    const own = dir && [dir, join(dir, "src")].some((d) => isDir(join(d, top)) || existsSync(join(d, `${top}.py`)));
    if (!own) return true;
  }
  return false;
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a failed test run's output says the tests couldn't run (a missing program, package or test script) rather
 * than that a test failed. `exitCode` 127 is a shell's "command not found". `dir` is where the command ran: the
 * project's package.json and Python folders there decide whether a missing module is the project's own.
 */
export function testsCouldNotRun(output: string, opts: { exitCode?: number | null; dir?: string } = {}): boolean {
  if (opts.exitCode === 127) return true;
  return ENVIRONMENT.some((re) => re.test(output)) || packageMissing(output, opts.dir) || pythonModuleMissing(output, opts.dir);
}
