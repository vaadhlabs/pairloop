import type { TerminalOpener } from "./terminal.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { NAME } from "../constants.js";
import { apiDeps, handleApi } from "./api.js";
import type { WorkerSpawner } from "./worker.js";
import type { Workspace } from "../workspace/file.js";

export type UiServer = { url: string; token: string; close(): Promise<void>; closed: Promise<void> };

const MAX_BODY = 1024 * 1024;
const DEFAULT_IDLE_MS = 30 * 60 * 1000;

const HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function sameToken(given: string | undefined, token: string): boolean {
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

class BodyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/json") throw new BodyError(415, "send application/json");
  const declared = Number(req.headers["content-length"] ?? 0);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = declared > MAX_BODY;
    if (over) reject(new BodyError(413, "body is over 1 MB"));
    // Past the limit the data is read and thrown away, not kept, so the client can finish sending and read our answer.
    req.on("data", (chunk: Buffer) => {
      if (over) return;
      size += chunk.length;
      if (size > MAX_BODY) {
        over = true;
        chunks.length = 0;
        reject(new BodyError(413, "body is over 1 MB"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("error", reject);
    req.on("end", () => {
      if (over) return;
      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new BodyError(400, "body is not valid JSON"));
      }
    });
  });
}

/** The page files sit beside this module in dist/ui; run from source (tests), they are in the repo's ui/ folder. */
async function pageFile(name: string): Promise<string> {
  try {
    return await readFile(fileURLToPath(new URL(`./${name}`, import.meta.url)), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return readFile(fileURLToPath(new URL(`../../ui/${name}`, import.meta.url)), "utf8");
  }
}

const escapeAttr = (v: string) => v.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The page with the token written into the script address, so the browser can load app.js. */
async function indexHtml(token: string): Promise<string> {
  const html = await pageFile("index.html");
  return html.replaceAll("__PAIRLOOP_TOKEN__", escapeAttr(token)).replaceAll("__PAIRLOOP_NAME__", escapeAttr(NAME));
}

const appJs = () => pageFile("app.js");

export async function startUiServer(
  root: string,
  opts: { port?: number; idleMs?: number; spawnWorker?: WorkerSpawner; openTerminal?: TerminalOpener; workspace?: Workspace } = {},
): Promise<UiServer> {
  const deps = apiDeps(opts.spawnWorker, opts.openTerminal, opts.workspace);
  const token = randomBytes(32).toString("hex");
  const idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
  let port = 0;
  let idle: NodeJS.Timeout;
  let resolveClosed!: () => void;
  const closed = new Promise<void>((r) => (resolveClosed = r));

  const send = (res: ServerResponse, status: number, body: unknown, type = "application/json; charset=utf-8") => {
    res.writeHead(status, { ...HEADERS, "Content-Type": type });
    res.end(typeof body === "string" ? body : JSON.stringify(body));
  };

  const server = createServer((req, res) => {
    void (async () => {
      const arm = () => {
        clearTimeout(idle);
        idle = setTimeout(() => void close(), idleMs);
      };
      arm();
      try {
        const host = req.headers.host;
        if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(res, 403, { error: "wrong host" });
        const origin = req.headers.origin;
        if (origin !== undefined && origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) {
          return send(res, 403, { error: "wrong origin" });
        }
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        const header = req.headers["x-pairloop-token"];
        const given = url.searchParams.get("t") ?? (Array.isArray(header) ? header[0] : header);
        if (!sameToken(given ?? undefined, token)) return send(res, 403, { error: "missing or wrong token" });

        const method = req.method ?? "GET";
        if (url.pathname === "/") {
          if (method !== "GET") return send(res, 405, { error: "method not allowed" });
          return send(res, 200, await indexHtml(token), "text/html; charset=utf-8");
        }
        if (url.pathname === "/app.js") {
          if (method !== "GET") return send(res, 405, { error: "method not allowed" });
          return send(res, 200, await appJs(), "text/javascript; charset=utf-8");
        }
        let body: unknown;
        if (method === "PUT" || method === "POST") body = await readBody(req);
        else if (method !== "GET" && method !== "DELETE") return send(res, 405, { error: "method not allowed" });
        const result = await handleApi(root, method, url.pathname, body, deps);
        if (!result) return send(res, 404, { error: "not found" });
        send(res, result.status, result.body);
      } catch (e) {
        if (res.headersSent) return void res.destroy();
        try {
          if (e instanceof BodyError) {
            if (e.status === 413) {
              res.setHeader("Connection", "close");
              // Answering while the client is still sending gets the answer lost to a reset. The rest of the body
              // is thrown away as it arrives; we answer when it has ended or after two seconds, then drop the socket.
              if (!req.complete) {
                await new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, 2000);
                  req.once("end", () => (clearTimeout(t), resolve()));
                  req.once("close", () => (clearTimeout(t), resolve()));
                });
              }
              res.once("finish", () => req.socket.destroy());
            }
            send(res, e.status, { error: e.message });
          } else send(res, 500, { error: e instanceof Error ? e.message : String(e) });
        } catch {
          res.destroy();
        }
      }
    })();
  });

  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= new Promise<void>((resolve) => {
      clearTimeout(idle);
      server.close(() => {
        resolveClosed();
        resolve();
      });
      server.closeAllConnections();
    });
    return closing;
  };

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", resolve);
  });
  port = (server.address() as AddressInfo).port;
  idle = setTimeout(() => void close(), idleMs);
  return { url: `http://127.0.0.1:${port}/?t=${token}`, token, close, closed };
}
