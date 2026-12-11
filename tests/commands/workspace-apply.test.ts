import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgent, type FakeStep } from "../../src/agents/fake.js";
import { applyRun } from "../../src/commands/apply.js";
import { discardRun } from "../../src/commands/discard.js";
import { restoreRun } from "../../src/commands/restore.js";
import { statusText } from "../../src/commands/status.js";
import { runLoop } from "../../src/loop/orchestrator.js";
import { acquireLock, readStatus, writeStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";
import { finishedRun } from "./worktree-run.js";
import { readWorkspace, type Workspace } from "../../src/workspace/file.js";

const PLAN = `## Goal\nMake the change.\n\n## Files\n- \`api/a.txt\`\n\n## Steps\n1. Write it\n\n## Acceptance checks\n- \`node -v\`\n\n## Difficulty\neasy\n`;
const ACCEPT: FakeStep = { output: JSON.stringify({ verdict: "accept", summary: "ok", findings: [] }) };
const ROLES = ["version: 1", "roles:", "  planner: { agent: claude-code }", "  implementer: { agent: codex }", "  reviewer: { agent: claude-code }", "  escalation: none", ""];

let folder: string;
let ws: Workspace;
const git = async (dir: string, ...a: string[]) => (await execa("git", a, { cwd: dir })).stdout.trim();
const at = (name: string, ...p: string[]) => join(folder, name, ...p);
const dirOf = (id: string) => join(ws.stateDir, "runs", id);

async function member(name: string, files: Record<string, string> = {}): Promise<void> {
  const dir = at(name);
  await mkdir(dir);
  await git(dir, "init", "-q");
  await git(dir, "config", "user.name", "Pairloop Test");
  await git(dir, "config", "user.email", "pairloop@example.com");
  await git(dir, "config", "commit.gpgsign", "false");
  for (const [f, c] of Object.entries({ "README.md": `# ${name}\n`, ...files })) {
    await mkdir(join(dir, f, ".."), { recursive: true });
    await writeFile(join(dir, f), c);
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-q", "-m", "initial");
}

/** A finished run in which `writes` were made by the implementer; its id. */
async function finished(writes: Record<string, string>): Promise<string> {
  const r = await runLoop(ws.folder, "change two repos", {
    agents: { planner: new FakeAgent([{ output: PLAN }]), implementer: new FakeAgent([{ write: writes }]), reviewer: new FakeAgent([ACCEPT]), escalation: null },
    log: () => {},
    workspace: ws,
  });
  expect(r.exitCode).toBe(0);
  return r.runId;
}

const apply = (id: string, only?: string) => applyRun(ws.folder, id, undefined, { workspace: ws, ...(only ? { only } : {}) });
const said = (r: { lines: string[] }) => r.lines.join("\n");

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), "pairloop-wsapply-")));
  await member("api");
  await member("web", { "src/keep.txt": "keep\n" });
  const file = join(folder, "shop.code-workspace");
  await writeFile(file, JSON.stringify({ folders: [{ path: "api" }, { path: "web" }] }));
  ws = await readWorkspace(file);
  await mkdir(ws.stateDir, { recursive: true });
  await writeFile(join(ws.stateDir, "config.yaml"), ROLES.join("\n"));
});
afterEach(async () => {
  await chmod(at("web", "src"), 0o755).catch(() => {});
  await rm(folder, { recursive: true, force: true });
});

describe("workspace apply, discard and restore", () => {
  it("ws apply: two clean patches land in both repos' working trees, indexes unchanged", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const indexes = [await git(at("api"), "ls-files", "-s"), await git(at("web"), "ls-files", "-s")];
    const r = await apply(id);
    expect(r.code).toBe(0);
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    expect(await readFile(at("web", "src", "w.txt"), "utf8")).toBe("w\n");
    expect([await git(at("api"), "ls-files", "-s"), await git(at("web"), "ls-files", "-s")]).toEqual(indexes);
    expect(await git(at("api"), "status", "--porcelain")).toBe("?? a.txt");
    const status = await readStatus(dirOf(id));
    expect(status.state).toBe("applied");
    expect(status.applied).toEqual(["api", "web"]);
    expect(status.reason).toBeUndefined();
    expect(existsSync(join(ws.stateDir, "worktrees", id))).toBe(false);
    expect(await git(at("api"), "worktree", "list", "--porcelain")).not.toContain(id);
    expect(said(r)).toContain("api/a.txt");
    expect(said(r)).toContain("web/src/w.txt");
    // the locks are released and no member keeps a .pairloop folder
    expect(existsSync(at("api", ".pairloop"))).toBe(false);
    expect((await apply(id)).code).toBe(1);
  });

  it("ws apply: one member conflicting writes nothing to any member and names that member with its 3-way command", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/README.md": "# web\nfrom run\n" });
    await writeFile(at("web", "README.md"), "# web\nfrom user\n");
    const r = await apply(id);
    expect(r.code).toBe(1);
    expect(existsSync(at("api", "a.txt"))).toBe(false);
    expect(await readFile(at("web", "README.md"), "utf8")).toBe("# web\nfrom user\n");
    const text = said(r);
    expect(text).toContain("member web:");
    expect(text).toContain(`git -C ${at("web")} apply --3way ${join(dirOf(id), "result-web.patch")}`);
    expect(text).not.toContain("member api:");
    expect(text).toContain("nothing was changed in any member");
    const status = await readStatus(dirOf(id));
    expect(status.state).toBe("accepted");
    expect(status.applied ?? []).toEqual([]);
    expect(existsSync(status.members![0]!.worktree)).toBe(true);
  });

  it.skipIf(process.getuid?.() === 0)("ws apply: a failure after the first member applied leaves the run accepted with applied listed, and a second apply finishes", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    // git apply --check doesn't write, so a folder that can't be written passes the check and fails the apply
    await chmod(at("web", "src"), 0o555);
    const r = await apply(id);
    expect(r.code).toBe(1);
    const text = said(r);
    expect(text).toContain("member web:");
    expect(text).toContain("applied api; not applied web");
    expect(text).toContain(`pairloop apply ${id} --workspace ${ws.file}`);
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    expect(existsSync(at("web", "src", "w.txt"))).toBe(false);
    let status = await readStatus(dirOf(id));
    expect(status.state).toBe("accepted");
    expect(status.applied).toEqual(["api"]);
    expect(existsSync(status.members![0]!.worktree)).toBe(false);
    expect(existsSync(status.members![1]!.worktree)).toBe(true);
    expect((await statusText(ws.folder, id, ws)).text).toContain("(applied; worktree removed)");

    await chmod(at("web", "src"), 0o755);
    const again = await apply(id);
    expect(again.code).toBe(0);
    expect(await readFile(at("web", "src", "w.txt"), "utf8")).toBe("w\n");
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    status = await readStatus(dirOf(id));
    expect(status.state).toBe("applied");
    expect(status.applied).toEqual(["api", "web"]);
    expect(existsSync(join(ws.stateDir, "worktrees", id))).toBe(false);
  });

  it("ws apply: --only applies one member", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const r = await apply(id, "web");
    expect(r.code).toBe(0);
    expect(existsSync(at("api", "a.txt"))).toBe(false);
    expect(await readFile(at("web", "src", "w.txt"), "utf8")).toBe("w\n");
    expect(said(r)).toContain("not applied yet: api");
    const status = await readStatus(dirOf(id));
    expect(status.state).not.toBe("applied");
    expect(status.applied).toEqual(["web"]);
    expect(existsSync(status.members![0]!.worktree)).toBe(true);
    expect(existsSync(status.members![1]!.worktree)).toBe(false);
    expect((await apply(id, "nope")).code).toBe(1);
    // the rest follows
    expect((await apply(id)).code).toBe(0);
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    expect((await readStatus(dirOf(id))).state).toBe("applied");
  });

  it("ws apply: a held .pairloop/lock in any member refuses the whole apply", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const release = await acquireLock(at("web"), "someone-else");
    try {
      const r = await apply(id);
      expect(r.code).toBe(1);
      expect(said(r)).toContain("member web is in use");
      expect(said(r)).toContain("someone-else");
      expect(existsSync(at("api", "a.txt"))).toBe(false);
      expect(existsSync(at("web", "src", "w.txt"))).toBe(false);
    } finally {
      await release();
    }
    // the run's own lock was let go too
    expect((await apply(id)).code).toBe(0);
  });

  it("ws apply: a symlink out of a member is refused before any member is touched", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    // apply rebuilds each patch from its worktree, so the link goes into the worktree itself
    await symlink("/etc", join(status.members![1]!.worktree, "src", "evil"));
    const r = await apply(id);
    expect(r.code).toBe(1);
    expect(said(r)).toContain("member web:");
    expect(said(r)).toContain("points outside the project");
    expect(said(r)).toContain("nothing was changed in any member");
    expect(existsSync(at("api", "a.txt"))).toBe(false);
    expect(existsSync(at("web", "src", "w.txt"))).toBe(false);
  });

  it("ws discard: removes every member tree and every member's refs", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    expect(await git(at("api"), "for-each-ref", `refs/pairloop/${id}/`)).not.toBe("");
    expect(await git(at("web"), "for-each-ref", `refs/pairloop/${id}/`)).not.toBe("");
    const r = await discardRun(ws.folder, id, undefined, { workspace: ws });
    expect(r.code).toBe(0);
    for (const n of ["api", "web"]) {
      expect(await git(at(n), "for-each-ref", `refs/pairloop/${id}/`)).toBe("");
      expect(await git(at(n), "worktree", "list", "--porcelain")).not.toContain(id);
    }
    expect(existsSync(join(ws.stateDir, "worktrees", id))).toBe(false);
    expect(existsSync(at("api", "a.txt"))).toBe(false);
    expect((await readStatus(dirOf(id))).state).toBe("discarded");
    expect(existsSync(dirOf(id))).toBe(true);
    expect((await discardRun(ws.folder, id, undefined, { workspace: ws })).code).toBe(1);
  });

  it("ws discard: after a partial apply the applied members stay applied and are named", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    expect((await apply(id, "api")).code).toBe(0);
    const r = await discardRun(ws.folder, id, undefined, { workspace: ws });
    expect(r.code).toBe(0);
    expect(said(r)).toContain("already applied and left as they are: api");
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    expect(await git(at("web"), "for-each-ref", `refs/pairloop/${id}/`)).toBe("");
  });

  it("ws restore: puts every member back to that round", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    const [api, web] = status.members!.map((m) => m.worktree) as [string, string];
    expect(existsSync(join(api, "a.txt"))).toBe(true);
    const r = await restoreRun(ws.folder, id, "start", ws);
    expect(r.ok).toBe(true);
    expect(existsSync(join(api, "a.txt"))).toBe(false);
    expect(existsSync(join(web, "src", "w.txt"))).toBe(false);
    expect(existsSync(join(dirOf(id), "result-api.patch"))).toBe(false);
    expect(r.message).toContain(`--workspace ${ws.file}`);
    // what the trees held was kept in every member, and brings it all back
    const kept = await restoreRun(ws.folder, id, "before-restore", ws);
    expect(kept.ok).toBe(true);
    expect(await readFile(join(api, "a.txt"), "utf8")).toBe("a\n");
    expect(await readFile(join(web, "src", "w.txt"), "utf8")).toBe("w\n");
    expect((await restoreRun(ws.folder, id, "nope", ws)).ok).toBe(false);
    // and the restored tree is what apply takes
    expect((await restoreRun(ws.folder, id, "start", ws)).ok).toBe(true);
    const applied = await apply(id);
    expect(applied.code).toBe(0);
    expect(said(applied)).toContain("nothing to apply");
    expect(existsSync(at("api", "a.txt"))).toBe(false);
  });

  it("ws: a gone member tree is named, with the workspace file in the hint", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    await rm(status.members![1]!.worktree, { recursive: true, force: true });
    const hint = `pairloop discard ${id} --workspace ${ws.file}`;
    expect((await statusText(ws.folder, id, ws)).text).toContain(hint);
    const r = await restoreRun(ws.folder, id, "start", ws);
    expect(r.ok).toBe(false);
    expect(r.message).toContain("member web");
    expect(r.message).toContain(hint);
    // discard still clears it
    expect((await discardRun(ws.folder, id, undefined, { workspace: ws })).code).toBe(0);
  });

  it("ws apply: a member lock makes .pairloop only when absent, and never removes one the user had", async () => {
    await mkdir(at("web", ".pairloop"));
    await writeFile(at("web", ".pairloop", "mine.txt"), "x\n");
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    expect((await apply(id)).code).toBe(0);
    expect(existsSync(at("web", ".pairloop", "mine.txt"))).toBe(true);
    expect(existsSync(at("api", ".pairloop"))).toBe(false);
    // a refused apply leaves no folder behind either
    const id2 = await finished({ "api/b.txt": "b\n" });
    const release = await acquireLock(at("api"), "someone-else");
    await release();
    const hold = await acquireLock(at("api"), "someone-else");
    expect((await apply(id2)).code).toBe(1);
    await hold();
    expect(existsSync(at("api", ".pairloop", "lock"))).toBe(false);
  });

  it("ws apply: a member already marked applied whose worktree survived is removed by the next apply, and says so", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    // the process died after the mark and before the worktree went
    await git(at("api"), "apply", join(dirOf(id), "result-api.patch"));
    status.applied = ["api"];
    status.reason = "applied; the worktree of api could not be removed (disk says no); delete it by hand";
    await writeStatus(dirOf(id), status);
    const r = await apply(id);
    expect(r.code).toBe(0);
    expect(said(r)).toContain("removed 1 worktree left behind");
    expect(existsSync(status.members![0]!.worktree)).toBe(false);
    expect(await git(at("api"), "worktree", "list", "--porcelain")).not.toContain(id);
    const after = await readStatus(dirOf(id));
    expect(after.state).toBe("applied");
    expect(after.applied).toEqual(["api", "web"]);
    expect(after.reason).toBeUndefined();
  });

  it("ws apply: a member whose patch is already in its working tree is marked applied without a write", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    await git(at("api"), "apply", join(dirOf(id), "result-api.patch"));
    const r = await apply(id);
    expect(r.code).toBe(0);
    expect(said(r)).toContain("member api: the patch is already in its working tree");
    expect(await readFile(at("api", "a.txt"), "utf8")).toBe("a\n");
    expect((await readStatus(dirOf(id))).applied).toEqual(["api", "web"]);
  });

  it("ws apply: the part-applied reason follows a later --only, and applied stays in member order", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    expect((await apply(id, "web")).code).toBe(0);
    let status = await readStatus(dirOf(id));
    expect(status.reason).toBe("part applied: web in, api not");
    expect((await apply(id, "api")).code).toBe(0);
    status = await readStatus(dirOf(id));
    expect(status.applied).toEqual(["api", "web"]);
    expect(status.reason).toBeUndefined();
  });

  it("apply: --only on a run in one repository is refused", async () => {
    const repo = await makeRepo();
    try {
      await finishedRun(repo.root, "r1", { "out.txt": "x\n" });
      const r = await applyRun(repo.root, "r1", undefined, { only: "api" });
      expect(r.code).toBe(1);
      expect(said(r)).toContain("--only names a workspace member");
      expect(existsSync(join(repo.root, "out.txt"))).toBe(false);
    } finally {
      await repo.cleanup();
    }
  });

  it("ws discard: an applied member whose worktree survived is removed too", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    status.applied = ["api"];
    await writeStatus(dirOf(id), status);
    const r = await discardRun(ws.folder, id, undefined, { workspace: ws });
    expect(r.code).toBe(0);
    expect(said(r)).toContain("2 member worktrees removed");
    expect(existsSync(status.members![0]!.worktree)).toBe(false);
    expect(await git(at("api"), "worktree", "list", "--porcelain")).not.toContain(id);
    expect(await git(at("web"), "worktree", "list", "--porcelain")).not.toContain(id);
  });

  it("ws restore: a round number works on a workspace run", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    const build = status.rounds!.find((r) => r.label.startsWith("build"))!;
    expect((await restoreRun(ws.folder, id, "start", ws)).ok).toBe(true);
    expect(existsSync(join(status.members![0]!.worktree, "a.txt"))).toBe(false);
    const r = await restoreRun(ws.folder, id, String(build.round), ws);
    expect(r.ok).toBe(true);
    expect(r.message).toContain(`round ${build.round} (${build.label})`);
    expect(await readFile(join(status.members![1]!.worktree, "src", "w.txt"), "utf8")).toBe("w\n");
    expect((await restoreRun(ws.folder, id, "99", ws)).ok).toBe(false);
  });

  it.skipIf(process.getuid?.() === 0)("ws restore: a restore that fails part-way says which members were restored and that before-restore undoes it", async () => {
    const id = await finished({ "api/a.txt": "a\n", "web/src/w.txt": "w\n" });
    const status = await readStatus(dirOf(id));
    const [api, web] = status.members!.map((m) => m.worktree) as [string, string];
    await chmod(join(web, "src"), 0o555);
    try {
      const r = await restoreRun(ws.folder, id, "start", ws);
      expect(r.ok).toBe(false);
      expect(r.message).toContain("member web could not be restored");
      expect(r.message).toContain("restored api");
      expect(r.message).toContain(`restore ${id} before-restore --workspace`);
      expect(existsSync(join(api, "a.txt"))).toBe(false);
    } finally {
      await chmod(join(web, "src"), 0o755);
    }
    expect((await restoreRun(ws.folder, id, "before-restore", ws)).ok).toBe(true);
    expect(await readFile(join(api, "a.txt"), "utf8")).toBe("a\n");
    expect(await readFile(join(web, "src", "w.txt"), "utf8")).toBe("w\n");
  });

  it("ws: a run and a --workspace that don't match are refused both ways", async () => {
    const id = await finished({ "api/a.txt": "a\n" });
    const r = await applyRun(ws.folder, id);
    expect(r.code).toBe(1);
    const other = join(folder, "other.code-workspace");
    await writeFile(other, JSON.stringify({ folders: [{ path: "api" }] }));
    const o = await readWorkspace(other);
    await mkdir(join(o.stateDir, "runs"), { recursive: true });
    expect((await applyRun(o.folder, id, undefined, { workspace: o })).code).toBe(1);
  });
});
