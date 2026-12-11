import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { writeStateIgnore } from "../commands/init.js";
import { DIR } from "../constants.js";
import { writeAtomic } from "../util/fs.js";
import type { Workspace } from "../workspace/file.js";
import { readLenient } from "./load.js";
import { personalRulesDir } from "./personal.js";
import { RULE_NAMES } from "./templates.js";

/**
 * One rules level of a workspace as the settings page edits it: Personal, Workspace, or a member's own. `within` is
 * the folder its files must really live in (the workspace's state folder, a member's repo); Personal has none, since
 * it is the user's own and its links are followed.
 */
export type Level = { id: string; title: string; dir: string; within?: string; repo?: boolean };

/** A rules write the page refuses; the message says why and that nothing was written. */
export class LevelRefused extends Error {}

export function workspaceLevels(ws: Workspace): Level[] {
  return [
    { id: "personal", title: "Personal", dir: personalRulesDir() },
    { id: "workspace", title: "Workspace", dir: join(ws.stateDir, "rules"), within: ws.stateDir },
    ...ws.members.map((m) => ({ id: `repo:${m.name}`, title: m.name, dir: join(m.repo, DIR, "rules"), within: m.repo, repo: true })),
  ];
}

/** A level's files as a run reads them (contained ones only from inside `within`), with what was skipped. */
export async function readLevel(level: Level) {
  const notes: string[] = [];
  const rules: Record<string, { text: string; tokens: number }> = {};
  for (const n of RULE_NAMES) {
    const text = (await readLenient(join(level.dir, `${n}.md`), notes, level.within)) ?? "";
    rules[n] = { text, tokens: Math.ceil(text.length / 4) };
  }
  return { id: level.id, title: level.title, dir: level.dir, rules, notes };
}

/**
 * Writes one rule file of a level, making its folder when missing. A contained level (the workspace's, a member's)
 * is written only inside its `within` folder: a member's repo must still be there, and no folder or file on the way
 * may be a link that leads out. A linked personal file (a dotfile manager's) is written through its link, so the link
 * stays; a personal folder the page makes is private to you (0700). When the write makes a member's `.pairloop`, it gets
 * the `.gitignore` init writes there, which ignores run state only: the rules are meant to be committed.
 */
export async function writeLevelRule(level: Level, name: string, text: string): Promise<void> {
  const shown = join(level.dir, `${name}.md`);
  let dir = level.dir;
  let top: string | undefined;
  let madeOwn = false;
  if (level.within === undefined) await mkdir(dir, { recursive: true, mode: 0o700 });
  else {
    // the workspace's state folder is pairloop's own and is made when missing; a member's repo never is
    if (!level.repo) await mkdir(level.within, { recursive: true });
    top = await realpath(level.within).catch(() => {
      throw new LevelRefused(`${level.title}'s repo ${level.within} is not there; nothing was written`);
    });
    dir = top;
    for (const part of relative(level.within, level.dir).split(sep)) {
      const next = join(dir, part);
      const made = await mkdir(next).then(
        () => true,
        (e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
          return false;
        },
      );
      if (made && level.repo && next === join(top, DIR)) madeOwn = true;
      dir = await realpath(next);
      if (!dir.startsWith(top + sep)) throw new LevelRefused(`${level.dir} resolves outside ${level.within}; nothing was written`);
    }
    if (madeOwn) await writeStateIgnore(join(top, DIR));
  }
  let file = join(dir, `${name}.md`);
  const st = await lstat(file).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return null;
    throw e;
  });
  if (st?.isSymbolicLink()) {
    file = await realpath(file).catch(() => {
      throw new LevelRefused(`${shown} is a link to a missing file; nothing was written`);
    });
    if (top !== undefined && !file.startsWith(top + sep)) throw new LevelRefused(`${shown} resolves outside ${level.within}; nothing was written`);
  } else if (st && !st.isFile()) throw new LevelRefused(`${shown} is not a file; nothing was written`);
  await writeAtomic(file, text);
}
