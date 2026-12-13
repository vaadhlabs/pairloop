import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";

// every case where a run stops for the human (exit 3), named as docs/spec.md lists them
const EXIT_3: Array<[string, RegExp]> = [
  ["tests fail before any change", /tests fail before any change/i],
  ["ask_human", /ask_human|asked for a person/i],
  ["gate without escalation", /no escalation agent/i],
  ["stuck or out of rounds without escalation", /stuck or ran out of fix rounds/i],
  ["escalated and still failing", /escalation still didn't pass/i],
  ["read-only violation", /read-only role changed files/i],
  ["invalid plan after retry", /plan is still invalid after one retry/i],
  ["reviewer output unreadable", /reviewer's output can't be read/i],
  ["second replan", /second replan/i],
  ["agent commit", /agent (made a commit|commits)/i],
  ["usage limit", /usage limit/i],
];

describe("docs", () => {
  it("docs: README lists every exit-3 case", async () => {
    const readme = await readFile(new URL("../README.md", import.meta.url), "utf8");
    const line = readme.split("\n").find((l) => /^Exit code 0 means accepted/.test(l)) ?? "";
    expect(line).not.toBe("");
    for (const [name, re] of EXIT_3) expect(line, name).toMatch(re);
  });

  it("docs: the spec lists every exit-3 case", async () => {
    const spec = await readFile(new URL("../docs/spec.md", import.meta.url), "utf8");
    const line = spec.split("\n").find((l) => /^Exit codes: 0 accepted/.test(l)) ?? "";
    expect(line).not.toBe("");
    for (const [name, re] of EXIT_3) expect(line, name).toMatch(re);
  });
});
