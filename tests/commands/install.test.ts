import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCommand } from "../../src/commands/install.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let root: string;
let out: string[];
beforeEach(async () => {
  repo = await makeRepo();
  root = repo.root;
  out = [];
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void out.push(a.join(" ")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await repo.cleanup();
});

describe("install", () => {
  it("install: claude writes command file", async () => {
    expect(await installCommand(root, "claude")).toBe(0);
    const text = await readFile(join(root, ".claude", "commands", "pairloop.md"), "utf8");
    expect(text).toContain('npx @tensorcost/pairloop "<the user\'s request>"');
    expect(text).not.toMatch(/npx pairloop\b/);
    expect(text).toMatch(/never commit/i);
    expect(out.join("\n")).toContain("wrote .claude/commands/pairloop.md");
  });

  it("install: cursor writes its command file and keeps an existing one", async () => {
    expect(await installCommand(root, "cursor")).toBe(0);
    const file = join(root, ".cursor", "commands", "pairloop.md");
    expect(await readFile(file, "utf8")).toContain("npx @tensorcost/pairloop");
    await writeFile(file, "mine");
    out.length = 0;
    expect(await installCommand(root, "cursor")).toBe(0);
    expect(await readFile(file, "utf8")).toBe("mine");
    expect(out.join("\n")).toContain("kept .cursor/commands/pairloop.md (exists)");
  });

  it("install: vscode merges existing tasks.json", async () => {
    await mkdir(join(root, ".vscode"), { recursive: true });
    const file = join(root, ".vscode", "tasks.json");
    await writeFile(
      file,
      JSON.stringify({ version: "2.0.0", tasks: [{ label: "build", type: "shell", command: "make" }], inputs: [{ id: "x", type: "promptString" }] }),
    );
    expect(await installCommand(root, "vscode")).toBe(0);
    const json = JSON.parse(await readFile(file, "utf8"));
    expect(json.tasks.map((t: { label: string }) => t.label)).toEqual(["build", "pairloop"]);
    expect(json.tasks[1]).toMatchObject({ type: "process", command: "npx", args: ["@tensorcost/pairloop", "${input:pairloopRequest}"] });
    expect(json.inputs.map((i: { id: string }) => i.id)).toEqual(["x", "pairloopRequest"]);
    // a second run changes nothing
    const before = await readFile(file, "utf8");
    expect(await installCommand(root, "vscode")).toBe(0);
    expect(await readFile(file, "utf8")).toBe(before);
    expect(out.join("\n")).toContain("kept .vscode/tasks.json");
  });

  it("install: vscode creates tasks.json when absent", async () => {
    expect(await installCommand(root, "vscode")).toBe(0);
    const json = JSON.parse(await readFile(join(root, ".vscode", "tasks.json"), "utf8"));
    expect(json.version).toBe("2.0.0");
    expect(json.tasks[0].label).toBe("pairloop");
  });

  it("install: vscode leaves a tasks.json it cannot parse alone", async () => {
    await mkdir(join(root, ".vscode"), { recursive: true });
    const file = join(root, ".vscode", "tasks.json");
    await writeFile(file, '{ // comment\n "tasks": [] }');
    expect(await installCommand(root, "vscode")).toBe(1);
    expect(await readFile(file, "utf8")).toBe('{ // comment\n "tasks": [] }');
    expect(out.join("\n")).toMatch(/add the pairloop task by hand/);
  });

  it("install: an unknown editor exits 1", async () => {
    expect(await installCommand(root, "emacs")).toBe(1);
    expect(out.join("\n")).toMatch(/cursor, claude or vscode/);
  });
});
