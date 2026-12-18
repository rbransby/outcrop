/**
 * Local mode: outcrop on this PC with no Supabase and no Vercel.
 *
 * Listens on 127.0.0.1 only and serves:
 *   GET  /local/events?d=<device id>  server-sent events: the PC's envelopes for that device, plus a `hello` on connect
 *   POST /local/send?d=<device id>    one envelope from the device (application/json)
 *   GET  anything else                the built web app (apps/web/dist), falling back to index.html
 *
 * The envelopes are the same encrypted ones that go over Supabase, handled by the same `deviceSession`, so a local
 * device proves itself with its key exactly as a remote one does. On top of that, only loopback Host names and
 * loopback page origins are let in, so a web page from elsewhere (or a DNS-rebinding trick) can't reach the server.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { health, type BasaltTarget } from "./basalt.ts";
import { ROOT, loadConfig, type DeviceConfig } from "./config.ts";
import { LOCAL_URL, addLocalDevice } from "./setup.ts";
import { deviceSession, type DeviceSession } from "./spike.ts";

export const LOCAL_PORT = 8787;
const MAX_BODY = 1 << 20; // 1 MiB: a long conversation, with room to spare
const KEEPALIVE_MS = 15_000;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'";
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".json": "application/json",
  ".woff2": "font/woff2", ".webmanifest": "application/manifest+json", ".txt": "text/plain; charset=utf-8",
};

/** True for a request this PC's own browser could have made: a loopback Host and, if there's an Origin, a loopback one. */
export function fromThisPc(headers: IncomingMessage["headers"]): boolean {
  let host: string;
  try {
    host = new URL(`http://${headers.host ?? ""}`).hostname;
  } catch {
    return false;
  }
  if (!LOOPBACK.has(host)) return false;
  const origin = headers.origin;
  if (origin === undefined) return true;
  try {
    const o = new URL(origin);
    return (o.protocol === "http:" || o.protocol === "https:") && LOOPBACK.has(o.hostname);
  } catch {
    return false;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export interface LocalServerOptions {
  port: number;
  devices: Pick<DeviceConfig, "id" | "name" | "key">[];
  target: BasaltTarget;
  /** The built web app; omit to serve only the /local routes. */
  distDir?: string;
  log?: (device: string, text: string) => void;
}

export interface LocalServer {
  port: number;
  close(): Promise<void>;
}

export async function startLocalServer(opts: LocalServerOptions): Promise<LocalServer> {
  const streams = new Map<string, Set<ServerResponse>>();
  const sessions = new Map<string, DeviceSession>();
  for (const d of opts.devices) {
    const open = new Set<ServerResponse>();
    streams.set(d.id, open);
    sessions.set(d.id, await deviceSession(d, opts.target, async (env) => {
      const frame = `data: ${JSON.stringify(env)}\n\n`;
      for (const res of open) res.write(frame);
    }, opts.log));
  }
  const dist = opts.distDir && existsSync(opts.distDir) ? resolve(opts.distDir) : null;

  const text = (res: ServerResponse, status: number, body: string) =>
    res.writeHead(status, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" }).end(body);

  function events(res: ServerResponse, device: string) {
    const open = streams.get(device);
    if (!open) return text(res, 404, "unknown device");
    res.writeHead(200, {
      "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive", "X-Content-Type-Options": "nosniff",
    });
    res.write("event: hello\ndata: {}\n\n");
    open.add(res);
    const ping = setInterval(() => res.write(": ping\n\n"), KEEPALIVE_MS);
    res.on("close", () => {
      clearInterval(ping);
      open.delete(res);
    });
  }

  async function send(req: IncomingMessage, res: ServerResponse, device: string) {
    const session = sessions.get(device);
    if (!session) return text(res, 404, "unknown device");
    // Requiring JSON also means a cross-site page can't send this without a CORS preflight, which is never granted.
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return text(res, 415, "expected application/json");
    let payload: unknown;
    try {
      payload = JSON.parse(await readBody(req));
    } catch {
      return text(res, 400, "bad body");
    }
    res.writeHead(202).end();
    void session.receive(payload); // a chat answers through the event stream; don't hold the POST open for it
  }

  function staticFile(req: IncomingMessage, res: ServerResponse, pathname: string) {
    if (!dist) {
      return res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP }).end(
        "<!doctype html><title>outcrop</title><p>The web app isn't built. Run <code>pnpm --filter @outcrop/web build</code> "
          + "and reload, or use the dev server: <code>pnpm web</code>, then http://localhost:5173.</p>",
      );
    }
    let file = resolve(dist, `.${decodeURIComponent(pathname)}`);
    if (file !== dist && !file.startsWith(dist + sep)) return text(res, 404, "not found");
    const isFile = existsSync(file) && statSync(file).isFile();
    if (!isFile) file = resolve(dist, "index.html"); // the app's own routes
    const isIndex = file.endsWith(`${sep}index.html`);
    res.writeHead(200, {
      "Content-Type": TYPES[extname(file)] ?? "application/octet-stream",
      "Cache-Control": isIndex ? "no-cache" : "public, max-age=31536000, immutable",
      "Content-Security-Policy": CSP,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    });
    if (req.method === "HEAD") return res.end();
    createReadStream(file).pipe(res);
  }

  const server = createServer((req, res) => {
    void (async () => {
      if (!fromThisPc(req.headers)) return text(res, 403, "outcrop local mode only answers this PC's own browser");
      const url = new URL(req.url ?? "/", "http://localhost");
      const device = url.searchParams.get("d") ?? "";
      if (url.pathname === "/local/events") return req.method === "GET" ? events(res, device) : text(res, 405, "GET only");
      if (url.pathname === "/local/send") return req.method === "POST" ? send(req, res, device) : text(res, 405, "POST only");
      if (req.method === "GET" || req.method === "HEAD") return staticFile(req, res, url.pathname);
      return text(res, 405, "method not allowed");
    })().catch(() => {
      if (!res.headersSent) text(res, 500, "error");
      else res.end();
    });
  });

  await new Promise<void>((ok, fail) => {
    server.once("error", fail);
    server.listen(opts.port, "127.0.0.1", () => ok());
  });
  return {
    port: (server.address() as AddressInfo).port,
    close: () =>
      new Promise<void>((ok) => {
        for (const open of streams.values()) for (const res of open) res.end();
        server.close(() => ok());
      }),
  };
}

export async function runLocal(target: BasaltTarget): Promise<void> {
  const config = loadConfig();
  if (!config.devices.some((d) => d.local)) {
    const { page } = await addLocalDevice(config, "this-pc");
    console.log(`Created a local device, "this-pc". To enrol this PC's browser, open ${page} and use its link.`);
  }
  const devices = config.devices.filter((d) => d.local);

  const h = await health(target.url);
  console.log(h.loaded ? `basalt: loaded at ${target.url}` : `basalt: NOT ready at ${target.url}. Start it with pnpm basalt.`);

  const distDir = `${ROOT}apps/web/dist`;
  const server = await startLocalServer({ port: LOCAL_PORT, devices, target, distDir });
  console.log(`outcrop local mode on ${LOCAL_URL} for ${devices.map((d) => `"${d.name}"`).join(", ")}`
    + (existsSync(distDir) ? "" : " (web app not built: run pnpm --filter @outcrop/web build, or use pnpm web)"));
  console.log("Ctrl+C to stop.");

  await new Promise<void>((ok) => process.once("SIGINT", () => ok()));
  await server.close();
}
