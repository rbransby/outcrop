/**
 * The browser's end of the channel: signs in to Supabase as this device, joins its private channel, and exchanges
 * encrypted envelopes with the PC. Supabase sees only ciphertext.
 */
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import {
  BROADCAST_EVENT, Counter, ReplayGuard, fromB64u, importKey, open, randomId, seal, topicFor,
  type Enrolment, type RequestBody, type Response, type RunEvent,
} from "@outcrop/protocol";

export type LinkStatus = "connecting" | "pc-offline" | "ready" | "error";

interface Pending {
  resolve: (data: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Link {
  onStatus: (status: LinkStatus, detail?: string) => void = () => {};
  onEvent: (ev: RunEvent) => void = () => {};

  private readonly sb: SupabaseClient;
  private readonly enrolment: Enrolment;
  private readonly counter = new Counter();
  private readonly guard = new ReplayGuard();
  private readonly pending = new Map<string, Pending>();
  private channel: RealtimeChannel | null = null;
  private key: CryptoKey | null = null;

  constructor(url: string, publishableKey: string, enrolment: Enrolment) {
    this.enrolment = enrolment;
    this.sb = createClient(url, publishableKey, {
      auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false, storageKey: "outcrop.auth" },
    });
  }

  async connect(): Promise<void> {
    this.onStatus("connecting");
    this.key = await importKey(fromB64u(this.enrolment.key));

    let { data } = await this.sb.auth.getSession();
    if (!data.session || data.session.user.email !== this.enrolment.email) {
      const signIn = await this.sb.auth.signInWithPassword({ email: this.enrolment.email, password: this.enrolment.password });
      if (signIn.error) return this.onStatus("error", `sign-in failed: ${signIn.error.message}`);
      data = { session: signIn.data.session };
    }
    const userId = data.session!.user.id;
    await this.sb.realtime.setAuth();

    const channel = this.sb.channel(topicFor(userId), {
      config: { private: true, broadcast: { self: false }, presence: { key: `device:${this.enrolment.deviceId}` } },
    });
    this.channel = channel;
    channel.on("presence", { event: "sync" }, () => {
      this.onStatus("pc" in channel.presenceState() ? "ready" : "pc-offline");
    });
    channel.on("broadcast", { event: BROADCAST_EVENT }, ({ payload }) => void this.receive(payload));
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") this.onStatus("pc" in channel.presenceState() ? "ready" : "pc-offline");
      else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") this.onStatus("error", err?.message ?? status);
      else if (status === "CLOSED") this.onStatus("connecting");
    });
  }

  async disconnect(): Promise<void> {
    await this.sb.removeAllChannels();
  }

  async signOut(): Promise<void> {
    await this.disconnect();
    await this.sb.auth.signOut();
  }

  /** Sends a request and resolves with the PC's response data. */
  async request(body: RequestBody, timeoutMs = 15_000): Promise<unknown> {
    if (!this.channel || !this.key) throw new Error("not connected");
    const id = randomId();
    const env = await seal(this.key, this.enrolment.deviceId, "u", this.counter.next(), { t: "req", id, ...body });
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("the PC didn't answer"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    const sent = await this.channel.send({ type: "broadcast", event: BROADCAST_EVENT, payload: env });
    if (sent !== "ok") {
      const p = this.pending.get(id);
      if (p) clearTimeout(p.timer);
      this.pending.delete(id);
      throw new Error(`couldn't send (${sent})`);
    }
    return answer;
  }

  private async receive(payload: unknown): Promise<void> {
    if (!this.key) return;
    let msg: Response | RunEvent;
    try {
      msg = (await open(this.key, payload, this.enrolment.deviceId, "d")) as Response | RunEvent;
    } catch {
      return; // not for us, or tampered with
    }
    if (!this.guard.accept((payload as { n: number }).n)) return;
    if (msg.t === "res") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      this.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.data);
      else p.reject(new Error(msg.error));
    } else if (msg.t === "ev") {
      this.onEvent(msg);
    }
  }
}
