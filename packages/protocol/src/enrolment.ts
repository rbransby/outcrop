/**
 * What an enrolment link carries, in its URL fragment (`#e=...`), which browsers never send to a server.
 * In M0 the link is the whole enrolment. In M2 the PC rotates the password and key on first use, so a link works once.
 *
 * A local device (`local: true`) talks to the agent directly on this PC, with no Supabase user, so its email and
 * password are empty. It uses the same key and envelopes as a remote device.
 */
import { fromB64u, toB64u } from "./b64.ts";

export interface Enrolment {
  /** Outcrop's device id. */
  deviceId: string;
  /** The device's Supabase sign-in; empty for a local device. */
  email: string;
  password: string;
  /** The device's 32-byte AES key, base64url. */
  key: string;
  /** Connects to the agent on this PC rather than through Supabase. */
  local?: boolean;
}

export function encodeEnrolment(e: Enrolment): string {
  const parts = [e.deviceId, e.email, e.password, e.key];
  if (e.local) parts.push("l");
  return toB64u(new TextEncoder().encode(JSON.stringify(parts)));
}

export function decodeEnrolment(text: string): Enrolment | null {
  try {
    const parts: unknown = JSON.parse(new TextDecoder().decode(fromB64u(text)));
    if (!Array.isArray(parts) || (parts.length !== 4 && parts.length !== 5)) return null;
    if (!parts.every((p) => typeof p === "string")) return null;
    const [deviceId, email, password, key, flag] = parts as string[];
    if (flag !== undefined && flag !== "l") return null;
    if (fromB64u(key!).length !== 32) return null;
    const e: Enrolment = { deviceId: deviceId!, email: email!, password: password!, key: key! };
    if (flag === "l") e.local = true;
    return e;
  } catch {
    return null;
  }
}
