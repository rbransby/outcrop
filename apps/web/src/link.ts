/**
 * The browser's end of the conversation with the PC: encrypts requests, decrypts the PC's responses and events, and
 * drops anything replayed. How the envelopes travel is the transport's business (transport.ts).
 */
import {
  Counter, ReplayGuard, fromB64u, importKey, open, randomId, seal,
  type Enrolment, type Envelope, type RequestBody, type Response, type RunEvent,
} from "@outcrop/protocol";
import type { LinkStatus, Transport } from "./transport.ts";

export type { LinkStatus } from "./transport.ts";

interface Pending {
  resolve: (data: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class Link {
  onStatus: (status: LinkStatus, detail?: string) => void = () => {};
  onEvent: (ev: RunEvent) => void = () => {};

  private readonly enrolment: Enrolment;
  private readonly transport: Transport;
  private readonly counter = new Counter();
  private readonly guard = new ReplayGuard();
  private readonly pending = new Map<string, Pending>();
  private key: CryptoKey | null = null;
  /** Set by disconnect: a connect still in progress must not open the transport afterwards. */
  private closed = false;

  constructor(enrolment: Enrolment, transport: Transport) {
    this.enrolment = enrolment;
    this.transport = transport;
  }

  get startHint(): string {
    return this.transport.startHint;
  }

  async connect(): Promise<void> {
    this.key = await importKey(fromB64u(this.enrolment.key));
    if (this.closed) return;
    await this.transport.open({
      envelope: (payload) => void this.receive(payload),
      status: (s, detail) => this.onStatus(s, detail),
    });
  }

  disconnect(): Promise<void> {
    this.closed = true;
    return this.transport.close();
  }

  signOut(): Promise<void> {
    this.closed = true;
    return this.transport.forget();
  }

  /** Sends a request and resolves with the PC's response data. */
  async request(body: RequestBody, timeoutMs = 15_000): Promise<unknown> {
    if (!this.key) throw new Error("not connected");
    const id = randomId();
    const env = await seal(this.key, this.enrolment.deviceId, "u", this.counter.next(), { t: "req", id, ...body });
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("the PC didn't answer"));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    try {
      await this.transport.send(env);
    } catch (e) {
      const p = this.pending.get(id);
      if (p) clearTimeout(p.timer);
      this.pending.delete(id);
      throw e;
    }
    return answer;
  }

  private async receive(payload: unknown): Promise<void> {
    if (!this.key || this.closed) return;
    let msg: Response | RunEvent;
    try {
      msg = (await open(this.key, payload, this.enrolment.deviceId, "d")) as Response | RunEvent;
    } catch {
      return; // not for us, or tampered with
    }
    if (!this.guard.accept((payload as Envelope).n)) return;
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
