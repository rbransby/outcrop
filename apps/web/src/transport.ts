/**
 * How envelopes reach the PC. The encryption, requests and events above this are the same either way (link.ts).
 *   SupabaseTransport: this device's private Supabase Realtime channel; the PC is online when it's present there.
 *   LocalTransport:    `pnpm agent local` on this PC, over server-sent events (in) and POST (out); the PC is
 *                      online while the event stream is open.
 */
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import { BROADCAST_EVENT, topicFor, type Enrolment, type Envelope } from "@outcrop/protocol";

export type LinkStatus = "connecting" | "pc-offline" | "ready" | "error";

export interface TransportHandlers {
  envelope(payload: unknown): void;
  status(status: LinkStatus, detail?: string): void;
}

export interface Transport {
  /** What to tell the user to run when the PC isn't there. */
  readonly startHint: string;
  open(handlers: TransportHandlers): Promise<void>;
  send(env: Envelope): Promise<void>;
  close(): Promise<void>;
  /** Closes and drops any sign-in this transport holds. */
  forget(): Promise<void>;
}

export class SupabaseTransport implements Transport {
  readonly startHint = "pnpm agent spike";
  private readonly sb: SupabaseClient;
  private readonly enrolment: Enrolment;
  private channel: RealtimeChannel | null = null;
  private closed = false;

  constructor(url: string, publishableKey: string, enrolment: Enrolment) {
    this.enrolment = enrolment;
    this.sb = createClient(url, publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "outcrop.auth" },
    });
  }

  async open(h: TransportHandlers): Promise<void> {
    h.status("connecting");
    let { data } = await this.sb.auth.getSession();
    if (!data.session || data.session.user.email !== this.enrolment.email) {
      const signIn = await this.sb.auth.signInWithPassword({ email: this.enrolment.email, password: this.enrolment.password });
      if (signIn.error) return h.status("error", `sign-in failed: ${signIn.error.message}`);
      data = { session: signIn.data.session };
    }
    await this.sb.realtime.setAuth();
    if (this.closed) return;

    const channel = this.sb.channel(topicFor(data.session!.user.id), {
      config: { private: true, broadcast: { self: false }, presence: { key: `device:${this.enrolment.deviceId}` } },
    });
    this.channel = channel;
    const pcStatus = () => h.status("pc" in channel.presenceState() ? "ready" : "pc-offline");
    channel.on("presence", { event: "sync" }, pcStatus);
    channel.on("broadcast", { event: BROADCAST_EVENT }, ({ payload }) => h.envelope(payload));
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") pcStatus();
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") h.status("error", err?.message ?? status);
      else if (status === "CLOSED") h.status("connecting");
    });
  }

  async send(env: Envelope): Promise<void> {
    if (!this.channel) throw new Error("not connected");
    const sent = await this.channel.send({ type: "broadcast", event: BROADCAST_EVENT, payload: env });
    if (sent !== "ok") throw new Error(`couldn't send (${sent})`);
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.sb.removeAllChannels();
    this.channel = null;
  }

  async forget(): Promise<void> {
    await this.close();
    await this.sb.auth.signOut();
  }
}

export class LocalTransport implements Transport {
  readonly startHint = "pnpm agent local";
  private readonly deviceId: string;
  private source: EventSource | null = null;
  private closed = false;

  constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  async open(h: TransportHandlers): Promise<void> {
    if (this.closed) return;
    h.status("connecting");
    const source = new EventSource(`/local/events?d=${encodeURIComponent(this.deviceId)}`);
    this.source = source;
    source.addEventListener("hello", () => h.status("ready"));
    source.onmessage = (e: MessageEvent<string>) => {
      try {
        h.envelope(JSON.parse(e.data));
      } catch {
        // not an envelope; ignore
      }
    };
    // EventSource reconnects on its own; until it does, the agent isn't there.
    source.onerror = () => h.status(source.readyState === EventSource.CLOSED ? "error" : "pc-offline");
  }

  async send(env: Envelope): Promise<void> {
    const res = await fetch(`/local/send?d=${encodeURIComponent(this.deviceId)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(env),
    });
    if (!res.ok) throw new Error(`couldn't send (HTTP ${res.status})`);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.source?.close();
    this.source = null;
  }

  async forget(): Promise<void> {
    await this.close();
  }
}
