/**
 * The PC end of the path in PLAN.md §2, for one device, whatever carries its envelopes: decrypts requests, streams
 * basalt's replies back as batched, encrypted deltas, and (for this PC's own browser) adds devices. Plus the
 * Supabase side: each remote device's private channel, with the PC shown as online through presence.
 *
 * Nothing is stored yet: the conversation lives in the page, and a phone that drops off mid-reply misses the rest.
 * Saving and resuming runs is M1.
 */
import {
  BROADCAST_EVENT, Counter, ReplayGuard, fromB64u, importKey, open, parseRequest, randomId, seal, topicFor,
  type ChatArgs, type DeviceAdded, type Downstream, type Envelope, type Usage,
} from "@outcrop/protocol";
import type { SupabaseClient } from "@supabase/supabase-js";
import { streamChat, type BasaltTarget } from "./basalt.ts";
import { requireSupabase, type Config, type DeviceConfig } from "./config.ts";
import { adminClient, heartbeat, join, signedInClient } from "./supabase.ts";

const FLUSH_MS = 150;
const HEARTBEAT_MS = 12 * 60 * 60 * 1000;

const consoleLog = (device: string, text: string) => console.log(`${new Date().toISOString().slice(11, 19)} [${device}] ${text}`);

export interface DeviceSession {
  /** Handles one envelope from the device: decrypts, checks for replays, answers. */
  receive(payload: unknown): Promise<void>;
}

/** What only this PC's own browser may ask for: managing devices. */
export interface DeviceAdmin {
  addDevice(name: string): Promise<DeviceAdded>;
}

/**
 * The PC's side of one device, apart from any transport: `transmit` sends an envelope to the device.
 * Supabase wires it to the device's channel; local mode to the browser's event stream; the tests to a pipe.
 * `admin` is given only to local devices.
 */
export async function deviceSession(
  device: Pick<DeviceConfig, "id" | "name" | "key">,
  target: BasaltTarget,
  transmit: (env: Envelope) => Promise<void>,
  log: (device: string, text: string) => void = consoleLog,
  admin?: DeviceAdmin,
): Promise<DeviceSession> {
  const key = await importKey(fromB64u(device.key));
  const guard = new ReplayGuard();
  const counter = new Counter();
  const runs = new Map<string, AbortController>();

  // Sends go out one at a time, in order.
  let queue = Promise.resolve();
  let sent = 0;
  const send = (msg: Downstream) => {
    queue = queue
      .then(async () => {
        await transmit(await seal(key, device.id, "d", counter.next(), msg));
        sent++;
      })
      .catch((e: unknown) => log(device.name, `send failed: ${String(e)}`));
  };

  async function chat(reqId: string, args: ChatArgs) {
    const runId = randomId();
    const ctl = new AbortController();
    runs.set(runId, ctl);
    send({ t: "res", id: reqId, ok: true, data: { runId } });

    let seq = 0;
    let reasoning = "";
    let content = "";
    const flush = () => {
      if (!reasoning && !content) return;
      const ev: Downstream = { t: "ev", kind: "run.delta", runId, seq: ++seq };
      if (reasoning) ev.reasoning = reasoning;
      if (content) ev.content = content;
      reasoning = content = "";
      send(ev);
    };
    const timer = setInterval(flush, FLUSH_MS);
    const start = performance.now();
    const sentBefore = sent;
    let ttft = NaN;
    let finish = "stop";
    let usage: Usage | undefined;
    try {
      const params: Parameters<typeof streamChat>[1] = { messages: args.messages, sessionId: args.sessionId, signal: ctl.signal };
      if (args.reasoningEffort) params.reasoningEffort = args.reasoningEffort;
      for await (const c of streamChat(target, params)) {
        if (c.kind === "delta") {
          if (Number.isNaN(ttft)) ttft = performance.now() - start;
          reasoning += c.reasoning ?? "";
          content += c.content ?? "";
        } else if (c.kind === "finish") finish = c.reason;
        else usage = c.usage;
      }
      flush();
      const done: Downstream = { t: "ev", kind: "run.done", runId, seq: ++seq, finish };
      if (usage) done.usage = usage;
      send(done);
    } catch (e) {
      flush();
      if (ctl.signal.aborted) send({ t: "ev", kind: "run.done", runId, seq: ++seq, finish: "cancelled" });
      else send({ t: "ev", kind: "run.error", runId, seq: ++seq, error: e instanceof Error ? e.message : String(e) });
    } finally {
      clearInterval(timer);
      runs.delete(runId);
      await queue;
      const secs = (performance.now() - start) / 1000;
      log(device.name, `run ${runId.slice(0, 6)}: ${finish}, ${usage?.completionTokens ?? "?"} tokens `
        + `(${usage?.cachedTokens ?? 0} of ${usage?.promptTokens ?? "?"} prompt tokens cached), first token `
        + `${(ttft / 1000).toFixed(2)} s, ${secs.toFixed(1)} s total, ${sent - sentBefore} messages sent`);
    }
  }

  return {
    async receive(payload: unknown) {
      let msg: unknown;
      try {
        msg = await open(key, payload, device.id, "u");
      } catch {
        return log(device.name, "dropped a message that doesn't decrypt");
      }
      if (!guard.accept((payload as Envelope).n)) return log(device.name, "dropped a replayed or stale message");
      const req = parseRequest(msg);
      if (!req) return log(device.name, "dropped a malformed request");
      switch (req.op) {
        case "ping":
          return send({ t: "res", id: req.id, ok: true, data: { pong: Date.now() } });
        case "run.cancel":
          runs.get(req.args.runId)?.abort();
          return send({ t: "res", id: req.id, ok: true, data: null });
        case "chat":
          return chat(req.id, req.args);
        case "devices.add": {
          if (!admin) return send({ t: "res", id: req.id, ok: false, error: "Devices can only be added from the PC itself." });
          try {
            const added = await admin.addDevice(req.args.name);
            log(device.name, `added the remote device "${added.name}"`);
            return send({ t: "res", id: req.id, ok: true, data: added });
          } catch (e) {
            return send({ t: "res", id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
    },
  };
}

async function serveDevice(sb: SupabaseClient, device: DeviceConfig, target: BasaltTarget): Promise<void> {
  const channel = sb.channel(topicFor(device.userId), {
    config: { private: true, broadcast: { self: false }, presence: { key: "pc" } },
  });
  const session = await deviceSession(device, target, async (env) => {
    const result = await channel.send({ type: "broadcast", event: BROADCAST_EVENT, payload: env });
    if (result !== "ok") throw new Error(`broadcast: ${result}`);
  });
  channel.on("broadcast", { event: BROADCAST_EVENT }, ({ payload }) => void session.receive(payload));

  await join(channel);
  await channel.track({ role: "pc", since: new Date().toISOString() });
  consoleLog(device.name, `listening on ${topicFor(device.userId)}`);
}

/** The PC's Supabase side: serves remote devices' channels and keeps the project awake. */
export interface Remote {
  /** The admin client, which holds the secret key and creates device users. */
  admin: SupabaseClient;
  serve(device: DeviceConfig): Promise<void>;
  close(): Promise<void>;
}

/** True once remote access is set up: Supabase's keys are in data/config.json and `pnpm agent setup` has run. */
export function remoteConfigured(config: Config): boolean {
  try {
    requireSupabase(config);
    return !!config.pc;
  } catch {
    return false;
  }
}

export async function startRemote(config: Config, target: BasaltTarget): Promise<Remote> {
  const s = requireSupabase(config);
  if (!config.pc) throw new Error("Run `pnpm agent setup` first.");
  const admin = adminClient(s);
  await heartbeat(admin);
  const beat = setInterval(() => heartbeat(admin).catch((e: unknown) => console.error(String(e))), HEARTBEAT_MS);
  const sb = await signedInClient(s, config.pc.email, config.pc.password);
  for (const device of config.devices.filter((d) => !d.local)) await serveDevice(sb, device, target);
  return {
    admin,
    serve: (device) => serveDevice(sb, device, target),
    async close() {
      clearInterval(beat);
      await sb.removeAllChannels();
    },
  };
}
