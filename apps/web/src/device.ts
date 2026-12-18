/**
 * This browser's enrolment: its device id, Supabase sign-in and key.
 *
 * M0 keeps it in localStorage. M2 moves the key into IndexedDB as a non-extractable CryptoKey and rotates the
 * sign-in on first use (PLAN.md §3).
 */
import { decodeEnrolment, type Enrolment } from "@outcrop/protocol";

const STORAGE_KEY = "outcrop.enrolment";

/** Takes an enrolment from the URL fragment (`#e=...`) if there is one, and removes it from the address bar. */
export function takeEnrolmentFromUrl(): Enrolment | null {
  const match = /^#e=([A-Za-z0-9_-]+)$/.exec(location.hash);
  if (!match) return null;
  history.replaceState(null, "", location.pathname + location.search);
  const e = decodeEnrolment(match[1]!);
  if (e) localStorage.setItem(STORAGE_KEY, JSON.stringify(e));
  return e;
}

export function storedEnrolment(): Enrolment | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Enrolment) : null;
  } catch {
    return null;
  }
}

export function forgetDevice(): void {
  localStorage.removeItem(STORAGE_KEY);
  for (const k of Object.keys(localStorage)) if (k.startsWith("outcrop.")) localStorage.removeItem(k);
}
