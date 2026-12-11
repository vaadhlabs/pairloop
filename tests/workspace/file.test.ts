import { afterEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { findWorkspace, parseJsonc, readWorkspace } from "../../src/workspace/file.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

/** A scratch folder (not in a repo) with the named subfolders; `repos` are git repos, `plain` are not. */
async function scratch(repos: string[], plain: string[] = []) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pairloop-ws-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  for (const r of repos) {
    await mkdir(join(root, r), { recursive: true });
    await execa("git", ["init", "-q"], { cwd: join(root, r) });
  }
  for (const p of plain) await mkdir(join(root, p), { recursive: true });
  return root;
}
const put = (root: string, name: string, text: string) => writeFile(join(root, name), text).then(() => join(root, name));

describe("parseJsonc", () => {
  it("keeps // and /* inside strings", () => {
    expect(parseJsonc('{ "u": "https://x.test/a/*b*/", // c\n "v": "a//b" /* d */ }')).toEqual({ u: "https://x.test/a/*b*/", v: "a//b" });
  });
  it("drops trailing commas, even before a comment", () => {
    expect(parseJsonc('{ "a": [1, 2, /* x */ ], "b": { "c": 1, }, }')).toEqual({ a: [1, 2], b: { c: 1 } });
  });
  it("reads past a byte order mark", () => {
    expect(parseJsonc("\uFEFF{ \"a\": 1 }")).toEqual({ a: 1 });
  });
  it("handles escaped quotes in strings", () => {
    expect(parseJsonc('{ "a": "q\\" // not a comment" }')).toEqual({ a: 'q" // not a comment' });
  });
});

describe("workspace", () => {
  it("workspace: reads folders with comments, trailing commas, ~ and absolute paths", async () => {
    const root = await scratch(["strapi", "website", "home/proj", "elsewhere"]);
    const prev = process.env.HOME;
    process.env.HOME = join(root, "home");
    try {
      const file = await put(root, "site.code-workspace", `{
        // the site
        "folders": [
          { "path": "strapi" },
          { "path": "website", },
          { "path": "~/proj" },
          { "path": "${join(root, "elsewhere")}" }, /* absolute */
        ],
        "settings": { "url": "http://a//b" },
      }`);
      const ws = await readWorkspace(file);
      expect(ws.members).toEqual([
        { name: "strapi", repo: join(root, "strapi") },
        { name: "website", repo: join(root, "website") },
        { name: "proj", repo: join(root, "home/proj") },
        { name: "elsewhere", repo: join(root, "elsewhere") },
      ]);
      expect(ws.notes).toEqual([]);
    } finally {
      process.env.HOME = prev;
    }
  });

  it("workspace: a folder entry's name wins over its base name", async () => {
    const root = await scratch(["a/web"]);
    const ws = await readWorkspace(await put(root, "w.code-workspace", '{"folders":[{"name":"front","path":"a/web"}]}'));
    expect(ws.members).toEqual([{ name: "front", repo: join(root, "a/web") }]);
  });

  it("workspace: duplicate member names are refused, naming both", async () => {
    const root = await scratch(["a/app", "b/app"]);
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"a/app"},{"path":"b/app"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(new RegExp(`"app".*${join(root, "a/app")}.*${join(root, "b/app")}`));
  });

  it("workspace: the same repo listed twice is refused, naming both entries", async () => {
    const root = await scratch(["a/app"]);
    await symlink(join(root, "a/app"), join(root, "link"));
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"a/app","name":"one"},{"path":"link","name":"two"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(`${join(root, "a/app")} is listed twice: a/app and link`);
  });

  it("workspace: the same path twice without names reports the repo listed twice", async () => {
    const root = await scratch(["x"]);
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"x"},{"path":"./x"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(/is listed twice: x and \.\/x/);
  });

  it("workspace: a symlinked member's default name is the real folder's base name", async () => {
    const root = await scratch(["real-name"]);
    await symlink(join(root, "real-name"), join(root, "alias"));
    const ws = await readWorkspace(await put(root, "w.code-workspace", '{"folders":[{"path":"alias"}]}'));
    expect(ws.members).toEqual([{ name: "real-name", repo: join(root, "real-name") }]);
  });

  it("workspace: a file with no folders list, or a non-object, is refused", async () => {
    const root = await scratch([]);
    await expect(readWorkspace(await put(root, "a.code-workspace", "{}"))).rejects.toThrow(/has no folders list/);
    await expect(readWorkspace(await put(root, "b.code-workspace", "[1]"))).rejects.toThrow(/has no folders list/);
    await expect(readWorkspace(await put(root, "c.code-workspace", "null"))).rejects.toThrow(/has no folders list/);
  });

  it("workspace: a file with no name before .code-workspace is refused", async () => {
    const root = await scratch(["a"]);
    await expect(readWorkspace(await put(root, ".code-workspace", '{"folders":[{"path":"a"}]}'))).rejects.toThrow(/needs a name/);
  });

  it("workspace: a uri entry is refused", async () => {
    const root = await scratch(["a"]);
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"a"},{"uri":"vscode-remote://ssh-remote+box/srv/x"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(/remote folder/);
  });

  it("workspace: a folder that isn't a git repo is skipped with a note naming it", async () => {
    const root = await scratch(["site"], ["notes"]);
    await mkdir(join(root, "site/sub"));
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"site"},{"path":"notes"},{"path":"site/sub"}]}');
    const ws = await readWorkspace(file);
    expect(ws.members.map((m) => m.name)).toEqual(["site"]);
    expect(ws.notes).toHaveLength(2);
    expect(ws.notes[0]).toMatch(/notes.*not a git repository/);
    expect(ws.notes[1]).toMatch(/site\/sub.*not its top level/);
  });

  it("workspace: a deleted folder is skipped with a note", async () => {
    const root = await scratch(["a"]);
    const ws = await readWorkspace(await put(root, "w.code-workspace", '{"folders":[{"path":"a"},{"path":"gone"}]}'));
    expect(ws.members).toHaveLength(1);
    expect(ws.notes).toEqual(["skipped gone: no such folder"]);
  });

  it("workspace: no git repo left is refused", async () => {
    const root = await scratch([], ["notes"]);
    const file = await put(root, "w.code-workspace", '{"folders":[{"path":"notes"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(/no git repository to work in.*notes/);
  });

  it("workspace: unreadable JSON is refused", async () => {
    const root = await scratch([]);
    await expect(readWorkspace(await put(root, "w.code-workspace", "{ folders: "))).rejects.toThrow(/as JSON/);
  });

  it("workspace: stateDir is <folder>/.pairloop/ws-<stem>", async () => {
    const root = await scratch(["a"]);
    const ws = await readWorkspace(await put(root, "site.code-workspace", '{"folders":[{"path":"a"}]}'));
    expect(ws.stem).toBe("site");
    expect(ws.folder).toBe(root);
    expect(ws.stateDir).toBe(join(root, ".pairloop", "ws-site"));
  });

  it("a file whose name doesn't end in .code-workspace is refused before it is read", async () => {
    const root = await scratch(["a"]);
    const file = await put(root, "team.json", '{"folders":[{"path":"a"}]}');
    await expect(readWorkspace(file)).rejects.toThrow(`${file}: a workspace file ends in .code-workspace`);
    await expect(readWorkspace(join(root, "nothing-here.json"))).rejects.toThrow(`${join(root, "nothing-here.json")}: a workspace file ends in .code-workspace`);
  });

  it("workspace: an entry name that is a path, . or .., or .pairloop or .git in any case, gives way to the folder's base name with a note", async () => {
    const root = await scratch(["a"]);
    for (const name of ["../x", "a/b", "a\\b", ".", "..", ".pairloop", ".PairLoop", ".git", ".GIT"]) {
      const ws = await readWorkspace(await put(root, "w.code-workspace", JSON.stringify({ folders: [{ path: "a", name }] })));
      expect(ws.members).toEqual([{ name: "a", repo: join(root, "a") }]);
      expect(ws.notes).toEqual([`${name} is shown as a`]);
    }
  });

  it('workspace: "Website (Next.js)" is shown as its folder\'s name; a plain entry name is kept with no note', async () => {
    const root = await scratch(["website", "cms"]);
    const ws = await readWorkspace(await put(root, "w.code-workspace", JSON.stringify({ folders: [{ path: "website", name: "Website (Next.js)" }, { path: "cms", name: "Strapi_v4.2-cms" }] })));
    expect(ws.members.map((m) => m.name)).toEqual(["website", "Strapi_v4.2-cms"]);
    expect(ws.notes).toEqual(["Website (Next.js) is shown as website"]);
  });

  it('workspace: "Web" and "web" are refused, naming both', async () => {
    const root = await scratch(["one", "two"]);
    const file = await put(root, "w.code-workspace", JSON.stringify({ folders: [{ path: "one", name: "Web" }, { path: "two", name: "web" }] }));
    await expect(readWorkspace(file)).rejects.toThrow(`${file}: "Web" (${join(root, "one")}) and "web" (${join(root, "two")}) are the same name ignoring case; give one a different "name"`);
  });

  it('workspace: a folder named "my app" needs a simple name: refused without one, kept with one', async () => {
    const root = await scratch(["my app"]);
    const without = await put(root, "w.code-workspace", '{"folders":[{"path":"my app"}]}');
    await expect(readWorkspace(without)).rejects.toThrow(`${without}: "my app" can't be a member name (pairloop uses it as a folder name); give the entry a simple "name" made of letters, digits, ".", "_" and "-"`);
    // an entry name that isn't safe either can't fall back to the folder's name
    const shown = await put(root, "w.code-workspace", '{"folders":[{"path":"my app","name":"My App"}]}');
    await expect(readWorkspace(shown)).rejects.toThrow(`"My App" can't be a member name`);
    const named = await readWorkspace(await put(root, "w.code-workspace", '{"folders":[{"path":"my app","name":"app"}]}'));
    expect(named.members).toEqual([{ name: "app", repo: join(root, "my app") }]);
    expect(named.notes).toEqual([]);
  });

  it("workspace: findWorkspace picks the only .code-workspace outside a repo and nothing inside one or when there are two", async () => {
    const root = await scratch(["repo"]);
    expect(await findWorkspace(root)).toBeNull();
    const one = await put(root, "a.code-workspace", "{}");
    expect(await findWorkspace(root)).toBe(one);
    await put(root, "b.code-workspace", "{}");
    expect(await findWorkspace(root)).toBeNull();
    await mkdir(join(root, "d.code-workspace"));
    await rm(join(root, "b.code-workspace"));
    expect(await findWorkspace(root)).toBe(one);
    await put(join(root, "repo"), "c.code-workspace", "{}");
    expect(await findWorkspace(join(root, "repo"))).toBeNull();
  });
});
