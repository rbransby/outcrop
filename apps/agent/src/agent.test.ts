import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  Counter, decodeEnrolment, fromB64u, importKey, newKeyBytes, open, randomId, seal, toB64u, type Downstream, type Envelope,
} from "@outcrop/protocol";
import { SseParser, health } from "./basalt.ts";
import { ROOT } from "./config.ts";
import { fromThisPc, startLocalServer, type LocalServer } from "./agent.ts";

describe("fromThisPc", () => {
  it("lets in loopback hosts, with or without a loopback origin", () => {
    assert.ok(fromThisPc({ host: "127.0.0.1:8787" }));
    assert.ok(fromThisPc({ host: "localhost:5173", origin: "http://localhost:5173" }));
    assert.ok(fromThisPc({ host: "[::1]:8787", origin: "http://127.0.0.1:8787" }));
  });
  it("keeps out other hosts (DNS rebinding) and other sites' pages", () => {
    assert.ok(!fromThisPc({ host: "evil.example:8787" }));
    assert.ok(!fromThisPc({ host: "192.168.1.5:8787" }));
    assert.ok(!fromThisPc({ host: "127.0.0.1:8787", origin: "https://evil.example" }));
    assert.ok(!fromThisPc({ host: "127.0.0.1:8787", origin: "null" }));
    assert.ok(!fromThisPc({}));
  });
});

/** A raw HTTP request, so tests can set Host and Origin (fetch won't). */
function raw(port: number, path: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c: Buffer) => (body += c.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end(opts.body);
  });
}

describe("local server", () => {
  const device = { id: "dev-local", name: "test", key: toB64u(newKeyBytes()) };
  const dist = mkdtempSync(join(tmpdir(), "outcrop-dist-"));
  let server: LocalServer;

  before(async () => {
    writeFileSync(join(dist, "index.html"), "<!doctype html><title>outcrop test</title>");
    writeFileSync(join(dist, "app.js"), "console.log(1)");
    server = await startLocalServer({
      port: 0,
      devices: [device],
      target: { url: "http://127.0.0.1:1", apiKey: "unused", model: "unused" },
      distDir: dist,
      log: () => {},
    });
  });
  after(async () => {
    await server.close();
    rmSync(dist, { recursive: true, force: true });
  });

  it("serves the app with its security headers, and index.html for the app's own routes", async () => {
    const js = await raw(server.port, "/app.js");
    assert.equal(js.status, 200);
    assert.match(String(js.headers["content-type"]), /javascript/);
    assert.match(String(js.headers["content-security-policy"]), /connect-src 'self'/);
    const route = await raw(server.port, "/some/route");
    assert.equal(route.status, 200);
    assert.match(route.body, /outcrop test/);
  });

  it("refuses paths outside the app", async () => {
    // Encoded slashes survive URL parsing and only become separators when decoded: these must not escape `dist`.
    for (const path of ["/..%2f..%2fpackage.json", "/..%5c..%5cpackage.json", "/%2e%2e%2f%2e%2e%2fpackage.json"]) {
      const r = await raw(server.port, path);
      assert.equal(r.status, 404, path);
    }
    // Plain and dot-encoded `..` are resolved by the URL parser itself, so they can only land inside the app.
    const dots = await raw(server.port, "/%2e%2e/%2e%2e/package.json");
    assert.ok(!dots.body.includes('"name"'), "must never serve a file from outside dist");
  });

  it("refuses other hosts and other sites' pages", async () => {
    assert.equal((await raw(server.port, "/", { headers: { Host: "evil.example" } })).status, 403);
    const post = await raw(server.port, `/local/send?d=${device.id}`, {
      method: "POST",
      headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(post.status, 403);
  });

  it("hands its enrolment only to this app's own pages", async () => {
    const ok = await raw(server.port, "/local/enrolment", { headers: { "Sec-Fetch-Site": "same-origin" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers["cache-control"], "no-store");
    const e = decodeEnrolment((JSON.parse(ok.body) as { e: string }).e);
    assert.deepEqual(e, { deviceId: device.id, email: "", password: "", key: device.key, local: true });
    for (const site of [undefined, "cross-site", "same-site", "none"]) {
      const r = await raw(server.port, "/local/enrolment", { headers: site ? { "Sec-Fetch-Site": site } : {} });
      assert.equal(r.status, 403, String(site));
    }
    const fromElsewhere = await raw(server.port, "/local/enrolment", {
      headers: { "Sec-Fetch-Site": "same-origin", Origin: "https://evil.example" },
    });
    assert.equal(fromElsewhere.status, 403);
  });

  it("refuses unknown devices and non-JSON posts", async () => {
    assert.equal((await raw(server.port, "/local/events?d=nobody")).status, 404);
    assert.equal((await raw(server.port, "/local/send?d=nobody", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).status, 404);
    assert.equal((await raw(server.port, `/local/send?d=${device.id}`, { method: "POST", headers: { "Content-Type": "text/plain" }, body: "{}" })).status, 415);
  });
});

const MOCK = "http://127.0.0.1:8081";
const keyFile = `${ROOT}data/basalt.key`;
const mockUp = existsSync(keyFile) && (await health(MOCK)).loaded;

describe("local server chat (mock engine)", { skip: mockUp ? false : "mock engine not running on :8081" }, () => {
  it("answers an encrypted chat over the event stream and POST", async () => {
    const device = { id: "dev-chat", name: "chat", key: toB64u(newKeyBytes()) };
    const key = await importKey(fromB64u(device.key));
    const server = await startLocalServer({
      port: 0,
      devices: [device],
      target: { url: MOCK, apiKey: readFileSync(keyFile, "utf8").trim(), model: "mock" },
      log: () => {},
    });
    const base = `http://127.0.0.1:${server.port}`;
    const ctl = new AbortController();
    try {
      const events = await fetch(`${base}/local/events?d=${device.id}`, { signal: ctl.signal });
      assert.equal(events.status, 200);

      const id = randomId();
      const env = await seal(key, device.id, "u", new Counter().next(), {
        t: "req", id, op: "chat", args: { messages: [{ role: "user", content: "hi" }], sessionId: "local-test" },
      });
      const sent = await fetch(`${base}/local/send?d=${device.id}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(env),
      });
      assert.equal(sent.status, 202);

      const parser = new SseParser();
      const decoder = new TextDecoder();
      const msgs: Downstream[] = [];
      let sawHello = false;
      for await (const bytes of events.body!) {
        const text = decoder.decode(bytes, { stream: true });
        if (text.includes("event: hello")) sawHello = true;
        for (const payload of parser.push(text)) {
          if (payload === "{}") continue; // the hello
          msgs.push((await open(key, JSON.parse(payload) as Envelope, device.id, "d")) as Downstream);
        }
        if (msgs.some((m) => m.t === "ev" && m.kind === "run.done")) break;
      }
      assert.ok(sawHello);
      const res = msgs[0];
      assert.ok(res && res.t === "res" && res.id === id && res.ok);
      const text = msgs.map((m) => (m.t === "ev" && m.kind === "run.delta" ? m.content ?? "" : "")).join("");
      assert.match(text, /^Hello from the mock engine\./);
    } finally {
      ctl.abort();
      await server.close();
    }
  });
});
