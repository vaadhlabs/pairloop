import { request } from "node:http";
import { createConnection } from "node:net";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startUiServer } from "../../src/ui/server.js";
import { makeRepo } from "../helpers/repo.js";

let repo: Awaited<ReturnType<typeof makeRepo>>;
let ui: Awaited<ReturnType<typeof startUiServer>>;
beforeEach(async () => {
  repo = await makeRepo();
});
afterEach(async () => {
  await ui?.close();
  await repo.cleanup();
  vi.useRealTimers();
});

const portOf = () => Number(new URL(ui.url).port);

/** node:http directly, so the Host and Origin headers can be set. */
function call(path: string, headers: Record<string, string> = {}, method = "GET", body?: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: portOf(), path, method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("ui", () => {
  it("ui: request without token is 403", async () => {
    ui = await startUiServer(repo.root);
    expect((await call("/")).status).toBe(403);
    expect((await call("/api/state")).status).toBe(403);
    expect((await call(`/?t=${"0".repeat(64)}`)).status).toBe(403);
    expect((await call("/api/state", { "x-pairloop-token": "short" })).status).toBe(403);
  });

  it("ui: serves the page with the token and sends security headers", async () => {
    ui = await startUiServer(repo.root);
    const r = await call(`/?t=${ui.token}`);
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"])).toContain("text/html");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["cache-control"]).toBe("no-store");
    const csp = String(r.headers["content-security-policy"]);
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("script-src 'self';");
    expect(csp).not.toContain("unsafe-inline'; style");
    expect(csp.match(/script-src[^;]*/)![0]).not.toContain("unsafe-inline");
    const viaHeader = await call("/api/state", { "x-pairloop-token": ui.token });
    expect(viaHeader.status).toBe(200);
  });

  it("ui: app.js needs the token and is served as javascript", async () => {
    ui = await startUiServer(repo.root);
    expect((await call("/app.js")).status).toBe(403);
    const r = await call(`/app.js?t=${ui.token}`);
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"])).toContain("text/javascript");
    expect(r.body).toContain("x-pairloop-token");
  });

  it("ui: wrong Host header is 403", async () => {
    ui = await startUiServer(repo.root);
    const path = `/?t=${ui.token}`;
    expect((await call(path, { Host: "evil.example.com" })).status).toBe(403);
    expect((await call(path, { Host: "127.0.0.1" })).status).toBe(403);
    expect((await call(path, { Host: `localhost:${portOf()}` })).status).toBe(200);
    expect((await call(path, { Origin: "http://evil.example.com" })).status).toBe(403);
    expect((await call(path, { Origin: `http://localhost:${portOf()}` })).status).toBe(200);
  });

  it("ui: binds to 127.0.0.1 only", async () => {
    ui = await startUiServer(repo.root);
    expect(new URL(ui.url).hostname).toBe("127.0.0.1");
    const reach = (host: string) =>
      new Promise<boolean>((resolve) => {
        const c = createConnection({ host, port: portOf() });
        c.on("connect", () => (c.destroy(), resolve(true)));
        c.on("error", () => resolve(false));
      });
    expect(await reach("127.0.0.1")).toBe(true);
    // every other address of this machine must refuse, which is what "bound to 127.0.0.1" means
    const others = Object.values(networkInterfaces()).flat().filter((i) => i && !i.internal && i.family === "IPv4");
    for (const i of others) expect(await reach(i!.address)).toBe(false);
  });

  it("ui: only JSON bodies, under 1 MB", async () => {
    ui = await startUiServer(repo.root);
    const h = { "x-pairloop-token": ui.token };
    expect((await call("/api/detect", { ...h, "content-type": "text/plain" }, "POST", "x")).status).toBe(415);
    expect((await call("/api/rules/shared", { ...h, "content-type": "application/json" }, "PUT", "{nope")).status).toBe(400);
    const big = JSON.stringify({ text: "x".repeat(1024 * 1024 + 10) });
    const r = await call("/api/rules/shared", { ...h, "content-type": "application/json" }, "PUT", big);
    expect(r.status).toBe(413);
    expect(JSON.parse(r.body)).toEqual({ error: "body is over 1 MB" });
    expect(r.headers.connection).toBe("close");
    // the server is still up for the next request
    expect((await call(`/?t=${ui.token}`)).status).toBe(200);
  });

  it("ui: idle timeout closes server", async () => {
    ui = await startUiServer(repo.root, { idleMs: 150 });
    await call(`/?t=${ui.token}`); // a request resets the timer
    await ui.closed;
    await expect(call(`/?t=${ui.token}`)).rejects.toThrow();
  });
});
