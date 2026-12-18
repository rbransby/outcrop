/**
 * The agent (`pnpm agent start`): serves this PC's own browser directly, with no Supabase or Vercel, and, once remote
 * access is set up, every remote device over Supabase too. Devices added from the app are served straight away.
 *
 * For this PC's browser it listens on 127.0.0.1 only and serves:
 *   GET  /local/events?d=<device id>  server-sent events: the PC's envelopes for that device, plus a `hello` on connect
 *   POST /local/send?d=<device id>    one envelope from the device (application/json)
 *   GET  /local/enrolment             the local device's enrolment, so this PC's browser enrols itself
 *   GET  anything else                the built web app (apps/web/dist), falling back to index.html
 *
 * The envelopes are the same encrypted ones that go over Supabase, handled by the same `deviceSession`, so a local
 * device proves itself with its key exactly as a remote one does. On top of that, only loopback Host names and
 * loopback page origins are let in, so a web page from elsewhere (or a DNS-rebinding trick) can't reach the server.
 */
import { createReadStream, existsSync, statSync } from "node:fs";
import { encodeEnrolment } from "@outcrop/protocol";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import { health, type BasaltTarget } from "./basalt.ts";
import { ROOT, loadConfig, type DeviceConfig } from "./config.ts";
import { LOCAL_URL, addLocalDevice, addRemoteDevice, deviceAdded } from "./setup.ts";
import { deviceSession, remoteConfigured, startRemote, type DeviceAdmin, type DeviceSession, type Remote } from "./session.ts";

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
  /** Device management for this PC's browser (its devices are all local). */
  admin?: DeviceAdmin;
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
    }, opts.log, opts.admin));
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

  /**
   * Hands the first device's enrolment to a page of this app. On top of the Host and Origin checks, the browser must
   * mark the request same-origin, so no other site can have it fetched, opened or navigated to; and with no CORS
   * headers a cross-site page couldn't read the answer anyway. Anything already on this PC could read data/ instead.
   */
  function enrolment(req: IncomingMessage, res: ServerResponse) {
    const d = opts.devices[0];
    if (!d) return text(res, 404, "no local device");
    if (req.headers["sec-fetch-site"] !== "same-origin") return text(res, 403, "only for this app's own pages");
    res.writeHead(200, {
      "Content-Type": "application/json", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    }).end(JSON.stringify({ e: encodeEnrolment({ deviceId: d.id, email: "", password: "", key: d.key, local: true }) }));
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
      if (url.pathname === "/local/enrolment") return req.method === "GET" ? enrolment(req, res) : text(res, 405, "GET only");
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

const NOT_SET_UP = "Remote access isn't set up yet. Create the Supabase project (README, step 1), put its keys in "
  + "data/config.json, run pnpm agent setup, then restart the agent.";

/** Runs the agent until Ctrl+C. */
export async function runAgent(target: BasaltTarget): Promise<void> {
  const config = loadConfig();
  if (!config.devices.some((d) => d.local)) {
    addLocalDevice(config, "this-pc");
    console.log(`Created a device for this PC's browser, "this-pc".`);
  }
  const local = config.devices.filter((d) => d.local);

  const h = await health(target.url);
  console.log(h.loaded ? `basalt: loaded at ${target.url}` : `basalt: NOT ready at ${target.url}. Start it with pnpm basalt.`);

  let remote: Remote | null = null;
  let remoteProblem = NOT_SET_UP;
  if (remoteConfigured(config)) {
    try {
      remote = await startRemote(config, target);
      const names = config.devices.filter((d) => !d.local).map((d) => `"${d.name}"`);
      console.log(`remote: on, serving ${names.length ? names.join(", ") : "no devices yet"}`);
    } catch (e) {
      remoteProblem = `Remote access couldn't start: ${e instanceof Error ? e.message : String(e)}. Restart the agent to try again.`;
      console.log(`remote: ${remoteProblem}`);
    }
  } else {
    console.log("remote: not set up yet (README, step 1). This PC's browser works without it.");
  }

  // One at a time, so two requests can't both take the same name.
  let adding = Promise.resolve();
  const admin: DeviceAdmin = {
    addDevice(name) {
      const run = adding.then(async () => {
        if (!remote) throw new Error(remoteProblem);
        const device = await addRemoteDevice(config, remote.admin, name);
        await remote.serve(device);
        return deviceAdded(config, device);
      });
      adding = run.then(() => {}, () => {});
      return run;
    },
  };

  const distDir = `${ROOT}apps/web/dist`;
  const server = await startLocalServer({ port: LOCAL_PORT, devices: local, target, distDir, admin });
  if (!existsSync(distDir)) console.log("The web app isn't built: run pnpm --filter @outcrop/web build, or use pnpm web.");
  console.log(`Open ${LOCAL_URL} in this PC's browser: it enrols itself, and "Add a device" there enrols your phone. `
    + "Ctrl+C to stop.");

  await new Promise<void>((ok) => process.once("SIGINT", () => ok()));
  await server.close();
  await remote?.close();
}
