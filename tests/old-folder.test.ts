import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execa } from "execa";
import { afterEach, describe, expect, it } from "vitest";
import { resolveRoot } from "../src/commands/common.js";
import { initCommand, initWorkspaceCommand } from "../src/commands/init.js";
import { startMcpServer } from "../src/mcp/server.js";
import { readWorkspace } from "../src/workspace/file.js";
import { makeRepo } from "./helpers/repo.js";
import { memberRepo } from "./helpers/workspace.js";

// The one line a project that still has relaykit's folder gets, word for word.
const LINE = "this project still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
const MEMBER_LINE = "this repo still has a .relay folder from relaykit; rename it: mv .relay .pairloop  (and change .relay/ to .pairloop/ in .gitignore)";
const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const NO_DETECT = { detectors: { agents: async () => [] as string[], endpoints: async () => [] } };

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** A repo whose `.relay/` holds an old config and a rule; nothing in it may be read, moved or removed. */
async function oldRepo(): Promise<string> {
  const repo = await makeRepo();
  cleanups.push(repo.cleanup);
  await mkdir(join(repo.root, ".relay", "rules"), { recursive: true });
  await writeFile(join(repo.root, ".relay", "config.yaml"), "version: 1\n");
  await writeFile(join(repo.root, ".relay", "rules", "shared.md"), "old rule\n");
  return repo.root;
}

const listing = async (dir: string) => (await readdir(dir, { recursive: true })).sort();

describe("old .relay folder", () => {
  it("a project with .relay and no .pairloop is refused wherever the root is resolved, and .relay is left as it was", async () => {
    const root = await oldRepo();
    const before = await listing(join(root, ".relay"));
    await expect(resolveRoot(root)).rejects.toThrow(LINE);
    expect(await listing(join(root, ".relay"))).toEqual(before);
    expect(existsSync(join(root, ".pairloop"))).toBe(false);
  });

  it("the CLI prints the one line and exits 1", async () => {
    const root = await oldRepo();
    const res = await execa("node", [cli, "status"], { cwd: root, reject: false });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.trim()).toBe(LINE);
    expect(existsSync(join(root, ".pairloop"))).toBe(false);
  });

  it("init refuses beside an old .relay and writes nothing", async () => {
    const root = await oldRepo();
    const gitignore = await readFile(join(root, ".gitignore"), "utf8").catch(() => null);
    await expect(initCommand(root, NO_DETECT)).rejects.toThrow(LINE);
    expect(existsSync(join(root, ".pairloop"))).toBe(false);
    expect(await readFile(join(root, ".gitignore"), "utf8").catch(() => null)).toBe(gitignore);
    expect(await readFile(join(root, ".relay", "rules", "shared.md"), "utf8")).toBe("old rule\n");
  });

  it("once .pairloop exists, a leftover .relay is ignored", async () => {
    const root = await oldRepo();
    await mkdir(join(root, ".pairloop"));
    expect(await resolveRoot(root)).toBe(root);
  });

  it("an MCP call in such a project is refused with the line", async () => {
    const root = await oldRepo();
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test", version: "0" });
    await Promise.all([startMcpServer({ root, transport: a }), client.connect(b)]);
    try {
      const r = (await client.callTool({ name: "pairloop_status", arguments: {} })) as { isError?: boolean; content: { text: string }[] };
      expect(r.isError).toBe(true);
      expect(r.content.map((c) => c.text).join("\n")).toContain(LINE);
    } finally {
      await client.close();
    }
  });

  it("a workspace whose .relay/ws-<stem> has no .pairloop/ws-<stem> is refused, init --workspace included", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-oldws-")));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await memberRepo(folder, "api");
    const file = join(folder, "shop.code-workspace");
    await writeFile(file, '{"folders":[{"path":"api"}]}');
    await mkdir(join(folder, ".relay", "ws-shop", "rules"), { recursive: true });
    await writeFile(join(folder, ".relay", "ws-shop", "config.yaml"), "version: 1\n");
    await expect(readWorkspace(file)).rejects.toThrow(LINE);
    const res = await execa("node", [cli, "init", "--workspace", file], { cwd: folder, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(folder) } });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.trim()).toBe(LINE);
    await expect(initWorkspaceCommand({ folder, stem: "shop", stateDir: join(folder, ".pairloop", "ws-shop") }, NO_DETECT)).rejects.toThrow(LINE);
    expect(existsSync(join(folder, ".pairloop"))).toBe(false);
    expect(await listing(join(folder, ".relay"))).toEqual(["ws-shop", "ws-shop/config.yaml", "ws-shop/rules"].sort());

    // another workspace's old folder in the same place is not this one's business
    await mkdir(join(folder, ".pairloop", "ws-shop"), { recursive: true });
    expect((await readWorkspace(file)).stateDir).toBe(join(folder, ".pairloop", "ws-shop"));
  });

  it("a workspace member repo with .relay and no .pairloop is refused by name, for any command that reads the workspace", async () => {
    const folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-oldmember-")));
    cleanups.push(() => rm(folder, { recursive: true, force: true }));
    await memberRepo(folder, "api");
    const web = await memberRepo(folder, "web");
    await mkdir(join(web, ".relay", "rules"), { recursive: true });
    await writeFile(join(web, ".relay", "rules", "shared.md"), "old rule\n");
    const file = join(folder, "shop.code-workspace");
    await writeFile(file, '{"folders":[{"path":"api"},{"path":"web"}]}');
    const line = `web: ${MEMBER_LINE}`;
    await expect(readWorkspace(file)).rejects.toThrow(line);
    for (const args of [["status"], ["doctor"], ["apply", "20260101-000000-abcd"]]) {
      const res = await execa("node", [cli, ...args, "--workspace", file], { cwd: folder, reject: false, env: { GIT_CEILING_DIRECTORIES: dirname(folder) } });
      expect(res.exitCode, args.join(" ")).toBe(1);
      expect(res.stderr.trim(), args.join(" ")).toBe(line);
    }
    expect(await listing(join(web, ".relay"))).toEqual(["rules", "rules/shared.md"]);
    expect(existsSync(join(web, ".pairloop"))).toBe(false);
    expect(existsSync(join(folder, ".pairloop"))).toBe(false);

    await mkdir(join(web, ".pairloop"));
    expect((await readWorkspace(file)).members.map((m) => m.name)).toEqual(["api", "web"]);
  });
});
