import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { execa } from "execa";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCommand } from "../../src/commands/run.js";
import { resumeCommand } from "../../src/commands/resume.js";
import { summarizeCost } from "../../src/cost/summary.js";
import { latestRun, readStatus } from "../../src/run/store.js";
import { makeRepo } from "../helpers/repo.js";
import { initCommand } from "../../src/commands/init.js";
import { writeFile } from "node:fs/promises";
import { PLAN, writeConfig, writeScript } from "./helpers.js";

const cli = fileURLToPath(new URL("../../dist/cli.js", import.meta.url));

let repo: Awaited<ReturnType<typeof makeRepo>>;
let scratch: string;
let out: string[];

beforeEach(async () => {
  repo = await makeRepo();
  scratch = await mkdtemp(join(tmpdir(), "pairloop-script-"));
  await writeConfig(repo.root);
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await repo.cleanup();
  await rm(scratch, { recursive: true, force: true });
});

describe("run", () => {
  it("run: prints summary and exits with loop code", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    const code = await runCommand(repo.root, "write a file");
    expect(code).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/\[plan\]/);
    expect(text).toMatch(/\[build\]/);
    expect(text).toMatch(/accepted/);
    expect(text).toMatch(/^Cost: /m);
    // the same figure is saved with the run
    const dir = join(repo.root, ".pairloop", "runs", (await latestRun(repo.root))!);
    const saved = (await readStatus(dir)).cost;
    const entries = (await readFile(join(dir, "log.jsonl"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(saved).toEqual(summarizeCost(entries));
    expect(saved!.calls).toBeGreaterThan(0);
    expect(text).toMatch(/Files changed:\n[^\n]*out\.txt/);
    // the file list comes before the next step, which is the last thing printed
    expect(text).toMatch(/Files changed:\n[^\n]*out\.txt[^\n]*\n[^\n]*1 file changed[^\n]*\nReview the changes with git status and git diff, then commit when you're happy\.$/);
    expect(await readFile(join(repo.root, "out.txt"), "utf8")).toBe("hello\n");
  });

  it("run: right after init, the new config, rules and .pairloop/.gitignore don't make the run refuse", async () => {
    await initCommand(repo.root, { detectors: { agents: async () => [], endpoints: async () => [] } });
    expect(existsSync(join(repo.root, ".pairloop", ".gitignore"))).toBe(true);
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    expect(await runCommand(repo.root, "write a file"), out.join("\n")).toBe(0);
  });

  it("run: any other change is refused, and the refusal names the changed files", async () => {
    await writeFile(join(repo.root, ".gitignore"), ".pairloop/\ndist/\n");
    for (const f of ["a", "b", "c", "d", "e", "f"]) await writeFile(join(repo.root, `${f}.txt`), f);
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    expect(await runCommand(repo.root, "write a file")).toBe(1);
    expect(out.join("\n")).toContain("the working tree has uncommitted changes (.gitignore, a.txt, b.txt, c.txt, d.txt and 2 more); commit or stash them");
    expect(out.join("\n")).toMatch(/; or run it in a worktree, which leaves your files alone: pairloop run --worktree "write a file"$/m);
  });

  it("run: --here (either place on the line) and --no-worktree run in place when worktree.default is true", async () => {
    await writeConfig(repo.root, "worktree: { default: true }");
    const env = { NODE_ENV: "test", PAIRLOOP_FAKE_SCRIPT: await writeScript(scratch) };
    for (const args of [["run", "--here", "write a file"], ["write a file", "--here"], ["run", "--no-worktree", "write a file"]]) {
      const r = await execa("node", [cli, ...args], { cwd: repo.root, reject: false, env, all: true });
      expect(r.exitCode, `${args.join(" ")}\n${r.all}`).toBe(0);
      expect(r.all).not.toMatch(/\[worktree\]/);
      expect(await readFile(join(repo.root, "out.txt"), "utf8")).toBe("hello\n");
      await rm(join(repo.root, "out.txt"));
    }
    // without it, the config's default holds: the file lands in the run's worktree
    const r = await execa("node", [cli, "write a file"], { cwd: repo.root, reject: false, env, all: true });
    expect(r.exitCode, r.all).toBe(0);
    expect(r.all).toMatch(/\[worktree\]/);
    expect(existsSync(join(repo.root, "out.txt"))).toBe(false);
  });

  it("run: an empty prompt exits 1 with a usage hint", async () => {
    expect(await runCommand(repo.root, "   ")).toBe(1);
    expect(out.join("\n")).toMatch(/usage/i);
  });

  it("run: a one-word prompt never starts a run", async () => {
    expect(await runCommand(repo.root, "statsu")).toBe(1);
    expect(out.join("\n")).toBe('did you mean "pairloop status"?');
    out.length = 0;
    expect(await runCommand(repo.root, "hello")).toBe(1);
    expect(out.join("\n")).toBe('a prompt needs more than one word, e.g. pairloop "add a health check endpoint"');
    expect(existsSync(join(repo.root, ".pairloop", "runs"))).toBe(false);
  });

  it("run: a one-word prompt from a file is fine", async () => {
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    expect(await runCommand(repo.root, "hello", { fromFile: true })).toBe(0);
  });

  it("run: a missing config prints its message, no stack, and exits 1", async () => {
    await rm(join(repo.root, ".pairloop"), { recursive: true });
    expect(await runCommand(repo.root, "do a thing")).toBe(1);
    const text = out.join("\n");
    expect(text).toMatch(/pairloop init/);
    expect(text).not.toMatch(/\n\s+at /);
  });

  it("resume: continues a run that was interrupted", async () => {
    // first attempt: the planner fails, so the run ends in error with the plan step unfinished
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch, [{ exitCode: 1 }]));
    expect(await runCommand(repo.root, "write a file")).toBe(1);
    const id = (await latestRun(repo.root))!;
    expect((await readStatus(join(repo.root, ".pairloop", "runs", id))).state).toBe("error");
    out.length = 0;
    vi.stubEnv("PAIRLOOP_FAKE_SCRIPT", await writeScript(scratch));
    expect(await resumeCommand(repo.root, id)).toBe(0);
    expect(out.join("\n")).toMatch(/accepted/);
  });

  it("run: Ctrl-C stops the loop, keeps the run and prints how to resume", async () => {
    const script = await writeScript(scratch, [{ delayMs: 30000, output: PLAN }]);
    const child = execa("node", [cli, "write a file"], {
      cwd: repo.root,
      reject: false,
      env: { NODE_ENV: "test", PAIRLOOP_FAKE_SCRIPT: script },
    });
    let seen = "";
    let sent = false;
    child.stdout?.on("data", (d: Buffer) => {
      seen += d.toString();
      if (seen.includes("[plan]") && !sent) {
        sent = true;
        child.kill("SIGINT");
      }
    });
    const res = await child;
    expect(res.exitCode).toBe(1);
    expect(res.stdout).toMatch(/Interrupted/);
    const id = (await latestRun(repo.root))!;
    expect((await readStatus(join(repo.root, ".pairloop", "runs", id))).state).toBe("interrupted");
  });
});
