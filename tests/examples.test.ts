import { afterEach, describe, expect, it } from "vitest";
import { copyFile, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeRepo } from "./helpers/repo.js";
import { loadConfig } from "../src/config/load.js";
import { loadTasks } from "../src/bench/tasks.js";

const dir = fileURLToPath(new URL("../examples", import.meta.url));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

describe("examples", () => {
  it("examples: the three example configs are there", async () => {
    expect((await readdir(dir)).filter((n) => n.endsWith(".yaml")).sort()).toEqual(["hosted.yaml", "local-model.yaml", "single-tool.yaml"]);
  });

  for (const name of ["hosted.yaml", "local-model.yaml", "single-tool.yaml"]) {
    it(`examples: ${name} loads`, async () => {
      const repo = await makeRepo();
      cleanups.push(repo.cleanup);
      await mkdir(join(repo.root, ".pairloop"));
      await copyFile(join(dir, name), join(repo.root, ".pairloop/config.yaml"));
      const cfg = await loadConfig(repo.root);
      expect(cfg.version).toBe(1);
    });
  }

  it("examples: the bench tasks load", async () => {
    const tasks = await loadTasks(join(dir, "bench"));
    expect(tasks.map((t) => t.name)).toEqual(["add-greeting", "write-sum"]);
  });
});

describe("profiles", () => {
  const profiles = fileURLToPath(new URL("../profiles", import.meta.url));
  const names = ["api-keys", "claude-only", "cursor-and-claude", "local-editor"];

  it("profiles: the four profiles are there", async () => {
    expect((await readdir(profiles)).sort()).toEqual(names.map((n) => `${n}.yaml`));
  });

  for (const name of names) {
    it(`profiles: ${name} is a valid config that keeps one session per call and the reviewer an agent`, async () => {
      const { loadProfile } = await import("../src/config/profile.js");
      const p = await loadProfile(name);
      const cfg = p.config as { sessions?: string; review?: { mode?: string }; roles: Record<string, { session?: string }> };
      expect(cfg.sessions).toBeUndefined();
      expect(cfg.review?.mode).toBeUndefined();
      for (const r of Object.values(cfg.roles)) expect(r.session).toBeUndefined();
      expect(p.text.startsWith("#")).toBe(true);
      const repo = await makeRepo();
      cleanups.push(repo.cleanup);
      await mkdir(join(repo.root, ".pairloop"));
      await copyFile(join(profiles, `${name}.yaml`), join(repo.root, ".pairloop/config.yaml"));
      expect((await loadConfig(repo.root)).version).toBe(1);
    });
  }
});
