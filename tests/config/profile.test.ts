import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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

  it("profile: a URL is named by its origin and path only, in the source and in every message", async () => {
    const url = "https://bob:pw@raw.example.com/team/p.yaml?token=SECRET123#frag";
    const p = await loadProfile(url, { fetch: serve(GOOD) });
    expect(p.source).toBe("https://raw.example.com/team/p.yaml");
    const fails = [
      loadProfile(url, { fetch: serve("nope", { status: 404, statusText: "Not Found" }) }),
      loadProfile(url, { fetch: serve(`${GOOD}# ${"x".repeat(70 * 1024)}\n`) }),
      loadProfile(url, { fetch: serve("version: 1\nroles: {}\n") }),
      loadProfile(url, { fetch: (async (u: string) => { throw new Error(`connect failed for ${u}`); }) as unknown as typeof fetch }),
    ];
    for (const f of fails) {
      const e = await f.then(() => null, (x: Error) => x);
      expect(e?.message).toContain("https://raw.example.com/team/p.yaml");
      expect(e?.message).not.toMatch(/SECRET123|bob|pw@|frag/);
    }
  });

  it("profile: redirects are followed by hand, at most three, each to https", async () => {
    const hops = (map: Record<string, string>, final = GOOD) => {
      const asked: Array<{ url: string; redirect: string | undefined }> = [];
      const f = (async (u: string, init?: RequestInit) => {
        asked.push({ url: u, redirect: init?.redirect });
        const to = map[u];
        return to === undefined ? new Response(final) : new Response(null, { status: 302, headers: { location: to } });
      }) as unknown as typeof fetch;
      return { f, asked };
    };
    const ok = hops({ "https://a.example/p.yaml": "https://b.example/p.yaml", "https://b.example/p.yaml": "/q.yaml" });
    expect((await loadProfile("https://a.example/p.yaml", { fetch: ok.f })).text).toBe(GOOD);
    expect(ok.asked).toEqual([
      { url: "https://a.example/p.yaml", redirect: "manual" },
      { url: "https://b.example/p.yaml", redirect: "manual" },
      { url: "https://b.example/q.yaml", redirect: "manual" },
    ]);
    const down = hops({ "https://a.example/p.yaml": "http://a.example/p.yaml" });
    await expect(loadProfile("https://a.example/p.yaml", { fetch: down.f })).rejects.toThrow("profile at https://a.example/p.yaml redirected to a non-https address");
    expect(down.asked.at(-1)!.url).toBe("https://a.example/p.yaml");
    const chain = hops({ "https://a.example/1": "https://a.example/2", "https://a.example/2": "https://a.example/3", "https://a.example/3": "https://a.example/4", "https://a.example/4": "https://a.example/5" });
    await expect(loadProfile("https://a.example/1", { fetch: chain.f })).rejects.toThrow("profile at https://a.example/1 redirected more than 3 times");
    const three = hops({ "https://a.example/1": "https://a.example/2", "https://a.example/2": "https://a.example/3", "https://a.example/3": "https://a.example/4" });
    expect((await loadProfile("https://a.example/1", { fetch: three.f })).text).toBe(GOOD);
  });

  it("profile: a file under the home folder is named with ~, and stray keys are dropped from its config", async () => {
    // homedir() reads HOME, so a temporary folder stands in for the home folder
    const home = await tmp();
    vi.stubEnv("HOME", home);
    const f = join(home, "team", "team.yaml");
    await mkdir(join(home, "team"));
    await writeFile(f, `${GOOD.replace("planner: { agent: claude-code }", "planner: { agent: claude-code, api_key: sk-STRAY, model: opus }")}limits: { day_usd: 5, monthly_usd: 9 }\nnot_a_section: 1\n`);
    const p = await loadProfile(f);
    vi.unstubAllEnvs();
    expect(p.source).toBe("~/team/team.yaml");
    expect(p.config).toEqual({
      version: 1,
      roles: { planner: { agent: "claude-code", model: "opus" }, implementer: { agent: "claude-code" }, reviewer: { agent: "claude-code" } },
      limits: { day_usd: 5 },
    });
  });

  it("profile: stray keys are dropped from each entry of an escalation list", async () => {
    const f = join(await tmp(), "team.yaml");
    await writeFile(f, `${GOOD}  escalation:\n    - { agent: claude-code, api_key: sk-STRAY }\n    - { agent: codex, model: m }\n`);
    expect(((await loadProfile(f)).config as { roles: { escalation: unknown } }).roles.escalation).toEqual([{ agent: "claude-code" }, { agent: "codex", model: "m" }]);
  });
});
