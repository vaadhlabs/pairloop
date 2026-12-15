import { readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { DIR } from "../constants.js";
import { ignoredFolders } from "../git/git.js";

const exists = (p: string) => readFile(p).then(() => true, () => false);

/** True when `p` is `base` or lies below it. */
export const within = (base: string, p: string) => {
  const rel = relative(base, p);
  return !rel.startsWith("..") && !isAbsolute(rel);
};

/** `root`'s real path, so paths read from links and install records compare with it. */
export const real = (p: string) => realpath(p).catch(() => p);

/** True when a package in `root/modules` (a node_modules folder) is a link to the project's own code. */
async function linksBack(root: string, modules: string): Promise<boolean> {
  const top = await real(root);
  const home = join(top, modules);
  const linksInside = async (dir: string, depth: number): Promise<boolean> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) {
        const to = await realpath(p).catch(() => null);
        if (to && within(top, to) && !within(home, to)) return true;
      } else if (depth === 0 && e.isDirectory() && e.name.startsWith("@") && (await linksInside(p, 1))) return true;
    }
    return false;
  };
  return linksInside(home, 0);
}

/**
 * True when `root` is a JS workspace: its node_modules then holds links back to the project's own packages, and a
 * worktree that linked it would run the project's original code. Known by package.json `workspaces`,
 * pnpm-workspace.yaml or lerna.json `packages`, or by a package in node_modules that is a link into the project.
 */
export async function jsWorkspace(root: string): Promise<boolean> {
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
  return linksBack(root, "node_modules");
}

/**
 * The ignored node_modules folders below the top of a project whose parts each install their own (`parts/a/node_modules`).
 * `link` can be linked into a worktree; `linksBack` can't, as they link back to the project's own code. One inside an
 * ignored folder, such as build output, isn't listed. A JS workspace has neither: its install makes them.
 */
export async function nestedModules(root: string): Promise<{ link: string[]; linksBack: string[] }> {
  const out = { link: [] as string[], linksBack: [] as string[] };
  const found = (await ignoredFolders(root)).filter((d) => d.endsWith("/node_modules") && !d.startsWith(`${DIR}/`));
  if (!found.length || (await jsWorkspace(root))) return out;
  for (const d of found.sort()) ((await linksBack(root, d)) ? out.linksBack : out.link).push(d);
  return out;
}
