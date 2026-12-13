import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfile } from "../../src/config/profile.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
});
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "pairloop-profile-"));
  dirs.push(d);
  return d;
};
const GOOD = "version: 1\nroles:\n  planner: { agent: claude-code }\n  implementer: { agent: claude-code }\n  reviewer: { agent: claude-code }\n";
const serve = (body: string | Uint8Array, init: ResponseInit = {}) => (async () => new Response(body, init)) as unknown as typeof fetch;

describe("profile", () => {
  it("profile: a shipped profile name loads and parses", async () => {
    const p = await loadProfile("claude-only");
    expect(p.source).toMatch(/claude-only/);
    expect(p.text).toContain("claude-code");
  });

  it("profile: a file path loads, and a missing name says so", async () => {
    const f = join(await tmp(), "team.yaml");
    await writeFile(f, GOOD);
    expect((await loadProfile(f)).source).toBe(f);
    await expect(loadProfile("no-such-profile")).rejects.toThrow("no profile named or at no-such-profile");
  });

  it("profile: an http URL is refused, an https one is fetched", async () => {
    await expect(loadProfile("http://x.example/p.yaml")).rejects.toThrow("profile URLs must use https");
    await expect(loadProfile("ftp://x.example/p.yaml")).rejects.toThrow("profile URLs must use https");
    const p = await loadProfile("https://x.example/p.yaml", { fetch: serve(GOOD) });
    expect(p.source).toBe("https://x.example/p.yaml");
  });

  it("profile: a profile over 64 KB is refused, by its body or its declared length", async () => {
    const big = `${GOOD}# ${"x".repeat(70 * 1024)}\n`;
    await expect(loadProfile("https://x.example/p.yaml", { fetch: serve(big) })).rejects.toThrow("profile at https://x.example/p.yaml is larger than 64 KB");
    await expect(loadProfile("https://x.example/p.yaml", { fetch: serve(GOOD, { headers: { "content-length": "999999" } }) })).rejects.toThrow("larger than 64 KB");
  });

  it("profile: a failed fetch names the URL", async () => {
    await expect(loadProfile("https://x.example/p.yaml", { fetch: serve("nope", { status: 404, statusText: "Not Found" }) })).rejects.toThrow("couldn't fetch profile at https://x.example/p.yaml: 404 Not Found");
    const down = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    await expect(loadProfile("https://x.example/p.yaml", { fetch: down })).rejects.toThrow("connection refused");
  });

  it("profile: invalid YAML or an invalid config is refused with the source named", async () => {
    await expect(loadProfile("https://x.example/p.yaml", { fetch: serve("version: 1\nroles: {planner: [") })).rejects.toThrow(/profile https:\/\/x\.example\/p\.yaml isn't a valid config/);
    await expect(loadProfile("https://x.example/p.yaml", { fetch: serve("version: 1\nroles:\n  planner: { agent: nope }\n  implementer: { agent: claude-code }\n  reviewer: { agent: claude-code }\n") })).rejects.toThrow(/isn't a valid config: roles\.planner\.agent: unknown agent "nope"/);
  });
});
