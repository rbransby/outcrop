/**
 * The PC side of the spike, end to end through the real crypto and basalt's mock engine, over an in-memory pipe
 * instead of Supabase. Skipped unless the mock engine is running: `pnpm basalt:mock`.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import {
  Counter, fromB64u, importKey, newKeyBytes, open, randomId, seal, toB64u, type Downstream, type Envelope, type RequestBody,
} from "@outcrop/protocol";
import { health } from "./basalt.ts";
import { ROOT } from "./config.ts";
import { deviceSession, type DeviceSession } from "./session.ts";

const MOCK = "http://127.0.0.1:8081";
const keyFile = `${ROOT}data/basalt.key`;
const mockUp = existsSync(keyFile) && (await health(MOCK)).loaded;

describe("spike device session (mock engine)", { skip: mockUp ? false : "mock engine not running on :8081" }, () => {
  const device = { id: "dev-test", name: "test", key: toB64u(newKeyBytes()) };
  const inbox: Envelope[] = [];
  const logs: string[] = [];
  let session: DeviceSession;
  let key: CryptoKey;
  const counter = new Counter();

  before(async () => {
    key = await importKey(fromB64u(device.key));
    session = await deviceSession(
      device,
      { url: MOCK, apiKey: readFileSync(keyFile, "utf8").trim(), model: "mock" },
      async (env) => void inbox.push(env),
      (_, text) => void logs.push(text),
    );
  });

  const request = async (body: RequestBody) => {
    const id = randomId();
    const env = await seal(key, device.id, "u", counter.next(), { t: "req", id, ...body });
    await session.receive(env);
    return { id, env };
  };

  /** Decrypts everything the PC has sent so far, waiting until `until` holds. */
  const received = async (until: (msgs: Downstream[]) => boolean, timeoutMs = 10_000): Promise<Downstream[]> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const msgs = await Promise.all(inbox.map((e) => open(key, e, device.id, "d") as Promise<Downstream>));
      if (until(msgs)) return msgs;
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(msgs).slice(0, 500)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };

  it("streams a chat reply as batched, ordered, encrypted deltas", async () => {
    inbox.length = 0;
    const { id } = await request({ op: "chat", args: { messages: [{ role: "user", content: "hi" }], sessionId: "t1" } });
    const msgs = await received((m) => m.some((x) => x.t === "ev" && x.kind === "run.done"));

    const res = msgs.find((m) => m.t === "res");
    assert.ok(res && res.t === "res" && res.id === id && res.ok);
    const runId = (res.data as { runId: string }).runId;

    const events = msgs.filter((m) => m.t === "ev");
    assert.ok(events.every((e) => e.runId === runId));
    assert.deepEqual(events.map((e) => e.seq), events.map((_, i) => i + 1), "seq counts up from 1 with no gaps");

    const text = events.map((e) => (e.kind === "run.delta" ? e.content ?? "" : "")).join("");
    assert.match(text, /^Hello from the mock engine\./);
    const done = events.at(-1)!;
    assert.ok(done.kind === "run.done" && done.finish === "stop" && done.usage && done.usage.completionTokens > 50);
    assert.ok(events.length < done.usage.completionTokens / 5, `batched: ${events.length} messages for ${done.usage.completionTokens} tokens`);
  });

  it("answers a ping", async () => {
    inbox.length = 0;
    const { id } = await request({ op: "ping", args: {} });
    const [res] = await received((m) => m.length === 1);
    assert.ok(res && res.t === "res" && res.id === id && res.ok);
  });

  it("ignores a replayed envelope", async () => {
    inbox.length = 0;
    const { env } = await request({ op: "ping", args: {} });
    await received((m) => m.length === 1);
    await session.receive(env);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(inbox.length, 1);
    assert.match(logs.at(-1)!, /replayed/);
  });

  it("ignores envelopes under another key, and malformed requests", async () => {
    inbox.length = 0;
    const stranger = await importKey(newKeyBytes());
    await session.receive(await seal(stranger, device.id, "u", counter.next(), { t: "req", id: "x", op: "ping", args: {} }));
    assert.match(logs.at(-1)!, /doesn't decrypt/);
    await session.receive(await seal(key, device.id, "u", counter.next(), { t: "req", id: "x", op: "shell", args: {} }));
    assert.match(logs.at(-1)!, /malformed/);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(inbox.length, 0);
  });
});

describe("adding devices", () => {
  const target = { url: "http://127.0.0.1:1", apiKey: "unused", model: "unused" };
  const added = { name: "phone", link: "https://chat.example/#e=x", qrSvg: "<svg/>" };

  async function ask(admin: Parameters<typeof deviceSession>[4], name: string) {
    const device = { id: "dev-admin", name: "this-pc", key: toB64u(newKeyBytes()) };
    const key = await importKey(fromB64u(device.key));
    const inbox: Envelope[] = [];
    const session = await deviceSession(device, target, async (env) => void inbox.push(env), () => {}, admin);
    const id = randomId();
    await session.receive(await seal(key, device.id, "u", new Counter().next(), { t: "req", id, op: "devices.add", args: { name } }));
    for (let i = 0; i < 100 && inbox.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    const res = (await open(key, inbox[0], device.id, "d")) as Downstream;
    assert.ok(res.t === "res" && res.id === id);
    return res;
  }

  it("adds a device when asked from this PC's browser", async () => {
    const names: string[] = [];
    const res = await ask({ addDevice: async (name) => (names.push(name), added) }, "phone");
    assert.deepEqual(res, { t: "res", id: res.id, ok: true, data: added });
    assert.deepEqual(names, ["phone"]);
  });

  it("refuses when the device isn't this PC's browser", async () => {
    const res = await ask(undefined, "phone");
    assert.ok(!res.ok && /only be added from the PC/.test(res.error));
  });

  it("passes on why adding failed", async () => {
    const res = await ask({ addDevice: async () => { throw new Error("Remote access isn't set up yet."); } }, "phone");
    assert.ok(!res.ok && res.error === "Remote access isn't set up yet.");
  });
});
