import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../src", import.meta.url));

async function sources(dir = src): Promise<Array<{ file: string; text: string }>> {
  const out: Array<{ file: string; text: string }> = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await sources(p)));
    else if (p.endsWith(".ts")) out.push({ file: p.slice(src.length + 1), text: await readFile(p, "utf8") });
  }
  return out;
}

const where = (files: Array<{ file: string; text: string }>, needle: string | RegExp) =>
  files.filter((f) => (typeof needle === "string" ? f.text.includes(needle) : needle.test(f.text))).map((f) => f.file).sort();

describe("single source", () => {
  it("the run-id pattern, the role list, readOptional and TAIL_LINES are each defined once", async () => {
    const files = await sources();
    expect(where(files, "/^[\\w-]+$/")).toEqual(["run/store.ts"]);
    expect(where(files, '"planner", "implementer", "reviewer", "escalation"]')).toEqual(["config/schema.ts"]);
    expect(where(files, /function readOptional\b/)).toEqual(["util/fs.ts"]);
    expect(where(files, /TAIL_LINES\s*=/)).toEqual(["steps/tests.ts"]);
  });
});
