import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  Counter, ReplayGuard, decodeEnrolment, encodeEnrolment, fromB64u, importKey, newKeyBytes, open, parseRequest, seal,
  toB64u, type Envelope,
} from "./index.ts";

describe("base64url", () => {
  it("round-trips every byte value", () => {
    const bytes = new Uint8Array(256).map((_, i) => i);
    const text = toB64u(bytes);
    assert.match(text, /^[A-Za-z0-9_-]+$/);
    assert.deepEqual(fromB64u(text), bytes);
  });
  it("rejects other alphabets", () => {
    assert.throws(() => fromB64u("ab+/"));
  });
});

describe("envelopes", async () => {
  const key = await importKey(newKeyBytes());
  const n = new Counter().next();

  it("round-trips a message", async () => {
    const env = await seal(key, "dev1", "u", n, { hello: "world" });
    assert.deepEqual(await open(key, env, "dev1", "u"), { hello: "world" });
  });

  it("uses a fresh nonce every time", async () => {
    const a = await seal(key, "dev1", "u", n, "same");
    const b = await seal(key, "dev1", "u", n, "same");
    assert.notEqual(a.iv, b.iv);
    assert.notEqual(a.ct, b.ct);
  });

  it("rejects a wrong key", async () => {
    const env = await seal(key, "dev1", "u", n, "x");
    const other = await importKey(newKeyBytes());
    await assert.rejects(open(other, env, "dev1", "u"));
  });

  it("rejects a flipped ciphertext bit", async () => {
    const env = await seal(key, "dev1", "u", n, "x");
    const ct = fromB64u(env.ct);
    ct[0]! ^= 1;
    await assert.rejects(open(key, { ...env, ct: toB64u(ct) }, "dev1", "u"));
  });

  it("binds the device, direction and counter", async () => {
    const env = await seal(key, "dev1", "u", n, "x");
    await assert.rejects(open(key, env, "dev2", "u"), /another device/);
    await assert.rejects(open(key, env, "dev1", "d"), /another device/);
    await assert.rejects(open(key, { ...env, d: "dev2" } satisfies Envelope, "dev2", "u")); // relabelled: AAD fails
    await assert.rejects(open(key, { ...env, n: n + 1 }, "dev1", "u"));
  });

  it("rejects things that aren't envelopes", async () => {
    await assert.rejects(open(key, { v: 2 }, "dev1", "u"), /not an outcrop envelope/);
    await assert.rejects(open(key, null, "dev1", "u"));
  });

  it("keeps keys unreadable unless asked", async () => {
    await assert.rejects(crypto.subtle.exportKey("raw", key));
  });
});

describe("counters and replay", () => {
  it("counts up even when called faster than the clock", () => {
    const c = new Counter();
    let last = 0;
    for (let i = 0; i < 10_000; i++) {
      const n = c.next();
      assert.ok(n > last);
      last = n;
    }
  });

  it("accepts each counter once, tolerating a little reordering", () => {
    const now = Date.now();
    const g = new ReplayGuard({ now: () => now });
    const base = now * 1000;
    assert.ok(g.accept(base + 10));
    assert.ok(g.accept(base + 5)); // late, but inside the window
    assert.ok(!g.accept(base + 10)); // replay
    assert.ok(!g.accept(base + 5)); // replay
    assert.ok(g.accept(base + 2_000_000)); // 2 s later
    assert.ok(!g.accept(base + 20)); // now older than the window
  });

  it("drops counters far from the clock", () => {
    const now = Date.now();
    const g = new ReplayGuard({ now: () => now, maxSkewMs: 60_000 });
    assert.ok(!g.accept((now - 61_000) * 1000)); // captured over a minute ago
    assert.ok(!g.accept((now + 61_000) * 1000)); // from the future
    assert.ok(g.accept((now - 59_000) * 1000));
    assert.ok(!g.accept(0));
    assert.ok(!g.accept(1.5));
  });
});

describe("enrolment links", () => {
  it("round-trips", () => {
    const e = { deviceId: "d1", email: "x@outcrop.invalid", password: "pw", key: toB64u(newKeyBytes()) };
    assert.deepEqual(decodeEnrolment(encodeEnrolment(e)), e);
  });
  it("round-trips a local device, and keeps remote ones remote", () => {
    const key = toB64u(newKeyBytes());
    const local = { deviceId: "d2", email: "", password: "", key, local: true };
    assert.deepEqual(decodeEnrolment(encodeEnrolment(local)), local);
    const remote = decodeEnrolment(encodeEnrolment({ deviceId: "d3", email: "e", password: "p", key }));
    assert.equal(remote?.local, undefined);
  });
  it("rejects junk and short keys", () => {
    assert.equal(decodeEnrolment("not!base64"), null);
    assert.equal(decodeEnrolment(toB64u(new TextEncoder().encode('["a","b","c","short"]'))), null);
  });
});

describe("parseRequest devices.add", () => {
  it("accepts a valid name and rejects others", () => {
    assert.deepEqual(parseRequest({ t: "req", id: "1", op: "devices.add", args: { name: "phone-2" } }),
      { t: "req", id: "1", op: "devices.add", args: { name: "phone-2" } });
    for (const name of ["", "-x", "a b", "x".repeat(33), "<script>", 5]) {
      assert.equal(parseRequest({ t: "req", id: "1", op: "devices.add", args: { name } }), null, String(name));
    }
  });
});

describe("parseRequest", () => {
  const chat = { t: "req", id: "r1", op: "chat", args: { messages: [{ role: "user", content: "hi" }], sessionId: "s" } };
  it("accepts a chat request", () => {
    assert.deepEqual(parseRequest(chat), chat);
  });
  it("drops unknown fields", () => {
    const parsed = parseRequest({ ...chat, args: { ...chat.args, extra: 1 } });
    assert.deepEqual(parsed, chat);
  });
  it("rejects malformed requests", () => {
    assert.equal(parseRequest({ ...chat, op: "rm -rf" }), null);
    assert.equal(parseRequest({ ...chat, args: { ...chat.args, messages: [{ role: "tool", content: "x" }] } }), null);
    assert.equal(parseRequest({ ...chat, args: { ...chat.args, messages: [] } }), null);
    assert.equal(parseRequest({ ...chat, args: { ...chat.args, reasoningEffort: "max" } }), null);
    assert.equal(parseRequest({ t: "req", id: "x".repeat(65), op: "ping", args: {} }), null);
    assert.equal(parseRequest("hi"), null);
  });
});
