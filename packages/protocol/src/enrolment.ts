/**
 * What an enrolment link carries, in its URL fragment (`#e=...`), which browsers never send to a server.
 * In M0 the link is the whole enrolment. In M2 the PC rotates the password and key on first use, so a link works once.
 */
import { fromB64u, toB64u } from "./b64.ts";

export interface Enrolment {
  /** Outcrop's device id. */
  deviceId: string;
  /** The device's Supabase sign-in. */
  email: string;
  password: string;
  /** The device's 32-byte AES key, base64url. */
  key: string;
}

export function encodeEnrolment(e: Enrolment): string {
  return toB64u(new TextEncoder().encode(JSON.stringify([e.deviceId, e.email, e.password, e.key])));
}

export function decodeEnrolment(text: string): Enrolment | null {
  try {
    const parts: unknown = JSON.parse(new TextDecoder().decode(fromB64u(text)));
    if (!Array.isArray(parts) || parts.length !== 4 || !parts.every((p) => typeof p === "string")) return null;
    const [deviceId, email, password, key] = parts as [string, string, string, string];
    if (fromB64u(key).length !== 32) return null;
    return { deviceId, email, password, key };
  } catch {
    return null;
  }
}
