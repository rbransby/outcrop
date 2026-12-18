/**
 * End-to-end encryption between one device and the PC.
 *
 * Each enrolled device shares a random 256-bit AES-GCM key with the PC. Supabase only ever carries `Envelope`s:
 * it sees who sent how much and when, never the contents.
 *
 * - Nonces are 96 random bits per message, so a reloaded page can never reuse one, whatever its counter does.
 * - Every envelope has a counter `n`, authenticated as additional data together with the device id and the direction.
 *   The receiver's `ReplayGuard` drops counters it has seen or that are too old, so a captured envelope can't be
 *   replayed, and one device's or direction's envelope can't be passed off as another's.
 */
import { fromB64u, randomBytes, toB64u } from "./b64.ts";

export const PROTOCOL_VERSION = 1;

/** "u": device → PC, "d": PC → device. */
export type Direction = "u" | "d";

export interface Envelope {
  v: typeof PROTOCOL_VERSION;
  /** The device id (outcrop's, not Supabase's user id). */
  d: string;
  r: Direction;
  n: number;
  iv: string;
  ct: string;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function newKeyBytes(): Uint8Array<ArrayBuffer> {
  return randomBytes(32);
}

/** Imports a raw 32-byte key. Keep `extractable` false outside enrolment, so page scripts can use the key but not read it. */
export function importKey(raw: Uint8Array<ArrayBuffer>, extractable = false): Promise<CryptoKey> {
  if (raw.length !== 32) throw new Error("an outcrop key is 32 bytes");
  return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, extractable, ["encrypt", "decrypt"]);
}

function aad(device: string, dir: Direction, n: number): Uint8Array<ArrayBuffer> {
  return encoder.encode(`outcrop/${PROTOCOL_VERSION}|${device}|${dir}|${n}`);
}

export async function seal(key: CryptoKey, device: string, dir: Direction, n: number, message: unknown): Promise<Envelope> {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error("bad counter");
  const iv = randomBytes(12);
  const plain = encoder.encode(JSON.stringify(message));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(device, dir, n) }, key, plain);
  return { v: PROTOCOL_VERSION, d: device, r: dir, n, iv: toB64u(iv), ct: toB64u(new Uint8Array(ct)) };
}

export function isEnvelope(x: unknown): x is Envelope {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return e.v === PROTOCOL_VERSION && typeof e.d === "string" && (e.r === "u" || e.r === "d")
    && typeof e.n === "number" && typeof e.iv === "string" && typeof e.ct === "string";
}

/**
 * Decrypts an envelope meant for `device` in direction `dir`. Throws on anything that doesn't authenticate:
 * a wrong key, a tampered byte, or a device id, direction or counter that differs from what was sealed.
 */
export async function open(key: CryptoKey, env: unknown, device: string, dir: Direction): Promise<unknown> {
  if (!isEnvelope(env)) throw new Error("not an outcrop envelope");
  if (env.d !== device || env.r !== dir) throw new Error("envelope for another device or direction");
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64u(env.iv), additionalData: aad(env.d, env.r, env.n) },
    key,
    fromB64u(env.ct),
  );
  return JSON.parse(decoder.decode(plain));
}

/**
 * Outgoing counters: microseconds since the epoch plus random low digits, and always above the last one.
 * A reloaded page or a restarted agent therefore starts above anything it sent before, without storing state,
 * and two tabs of one device are very unlikely to pick the same value.
 */
export class Counter {
  private last = 0;
  next(): number {
    const now = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    this.last = Math.max(this.last + 1, now);
    return this.last;
  }
}

/**
 * Accepts each counter at most once. Counters may arrive slightly out of order: anything newer than the newest
 * seen so far minus `windowSize` is accepted once; anything older is dropped.
 *
 * Counters are timestamps (see `Counter`), so a counter more than `maxSkewMs` from this machine's clock is dropped
 * too. That bounds what a fresh guard (after a restart or reload) can be made to accept: an envelope captured
 * earlier can only be replayed within that window, and only once.
 */
export class ReplayGuard {
  private newest = 0;
  private readonly seen = new Set<number>();
  private readonly windowSize: number;
  private readonly maxSkewMs: number;
  private readonly now: () => number;

  constructor(opts: { windowSize?: number; maxSkewMs?: number; now?: () => number } = {}) {
    this.windowSize = opts.windowSize ?? 1_000_000; // 1 s of counter values
    this.maxSkewMs = opts.maxSkewMs ?? 10 * 60_000;
    this.now = opts.now ?? Date.now;
  }

  accept(n: number): boolean {
    if (!Number.isSafeInteger(n) || n <= 0) return false;
    if (Math.abs(n / 1000 - this.now()) > this.maxSkewMs) return false;
    if (n <= this.newest - this.windowSize || this.seen.has(n)) return false;
    this.seen.add(n);
    if (n > this.newest) {
      this.newest = n;
      for (const old of this.seen) if (old <= this.newest - this.windowSize) this.seen.delete(old);
    }
    return true;
  }
}
