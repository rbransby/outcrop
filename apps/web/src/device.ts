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

/** True when this page is served from this PC itself (`pnpm agent local` or `pnpm web`), never on the hosted site. */
export function onThisPc(): boolean {
  return ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
}

/**
 * Asks `pnpm agent local` for this PC's local enrolment and keeps it. Null if the agent isn't running (or the page
 * isn't served from this PC). The agent answers only same-origin requests from loopback pages.
 */
export async function fetchLocalEnrolment(): Promise<Enrolment | null> {
  if (!onThisPc()) return null;
  try {
    const res = await fetch("/local/enrolment", { cache: "no-store" });
    if (!res.ok || !(res.headers.get("content-type") ?? "").startsWith("application/json")) return null;
    const body = (await res.json()) as { e?: unknown };
    const e = typeof body.e === "string" ? decodeEnrolment(body.e) : null;
    if (!e?.local) return null;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(e));
    return e;
  } catch {
    return null;
  }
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
