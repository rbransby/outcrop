import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import type { Config } from "./config.ts";

type SupabaseSettings = Config["supabase"];

/** A client with the secret key: user administration and the heartbeat. Never leaves the PC. */
export function adminClient(s: SupabaseSettings): SupabaseClient {
  return createClient(s.url, s.secretKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** A client signed in as a user, with Realtime authorised as that user (needed for private channels). */
export async function signedInClient(s: SupabaseSettings, email: string, password: string): Promise<SupabaseClient> {
  const sb = createClient(s.url, s.publishableKey, {
    auth: { persistSession: false, autoRefreshToken: true, detectSessionInUrl: false },
  });
  const { error } = await sb.auth.signInWithPassword({ email, password });
  if (error) throw new Error(`Supabase sign-in failed for ${email}: ${error.message}`);
  await sb.realtime.setAuth();
  return sb;
}

/** A client with only the publishable key: what a stranger who loads the web app has. */
export function anonymousClient(s: SupabaseSettings): SupabaseClient {
  return createClient(s.url, s.publishableKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

/** Subscribes, resolving once joined and rejecting with Realtime's reason if the join is refused or times out. */
export function join(channel: RealtimeChannel, timeoutMs = 10_000): Promise<RealtimeChannel> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out joining")), timeoutMs);
    channel.subscribe((status, err) => {
      if (status === "SUBSCRIBED") {
        clearTimeout(timer);
        resolve(channel);
      } else if (status === "CHANNEL_ERROR" || status === "TIMED_OUT" || status === "CLOSED") {
        clearTimeout(timer);
        reject(new Error(err?.message ?? status));
      }
    });
  });
}

/** Records database activity, so a free project isn't paused while the PC is in use. */
export async function heartbeat(admin: SupabaseClient): Promise<void> {
  const { error } = await admin.from("outcrop_heartbeat").upsert({ id: 1, at: new Date().toISOString() });
  if (error) throw new Error(`heartbeat failed (has supabase/setup.sql been run?): ${error.message}`);
}

/** Random lowercase hex, for the made-up e-mail addresses of outcrop's Supabase users. */
export function hex(bytes: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}
