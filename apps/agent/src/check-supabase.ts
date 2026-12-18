/**
 * Confirms the Supabase lock-down from PLAN.md §3 against the live project:
 *  - the PC and a device can join the device's channel and exchange messages both ways;
 *  - a device can't join another device's channel;
 *  - nobody can use a public (non-private) channel;
 *  - a stranger with only the publishable key can't join anything, and can't sign up.
 */
import { BROADCAST_EVENT, randomId, topicFor } from "@outcrop/protocol";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadConfig, requireSupabase } from "./config.ts";
import { adminClient, anonymousClient, heartbeat, join, signedInClient } from "./supabase.ts";

function report(name: string, ok: boolean, detail: string): boolean {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}: ${detail}`);
  return ok;
}

/** Tries to join; returns the refusal's reason, or null if the join succeeded (and leaves again). */
async function refusal(sb: SupabaseClient, topic: string, isPrivate: boolean): Promise<string | null> {
  const ch = sb.channel(topic, { config: { private: isPrivate } });
  try {
    await join(ch, 8000);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  } finally {
    await sb.removeChannel(ch);
  }
}

export async function checkSupabase(): Promise<boolean> {
  const config = loadConfig();
  const s = requireSupabase(config);
  const device = config.devices.find((d) => !d.local);
  if (!config.pc || !device) throw new Error("Run `pnpm agent setup`, then `pnpm agent enrol NAME`, first.");
  const admin = adminClient(s);
  let ok = true;

  await heartbeat(admin);
  ok = report("heartbeat", true, "the secret key can write outcrop_heartbeat") && ok;

  const pc = await signedInClient(s, config.pc.email, config.pc.password);
  const dev = await signedInClient(s, device.email, device.password);
  const anon = anonymousClient(s);
  const topic = topicFor(device.userId);

  // Both ends of the device's own channel, and a round trip.
  const pcCh = pc.channel(topic, { config: { private: true, broadcast: { self: false } } });
  const devCh = dev.channel(topic, { config: { private: true, broadcast: { self: false } } });
  const pcGot = new Promise<number>((resolve) => pcCh.on("broadcast", { event: BROADCAST_EVENT }, () => resolve(performance.now())));
  const devGot = new Promise<number>((resolve) => devCh.on("broadcast", { event: BROADCAST_EVENT }, () => resolve(performance.now())));
  try {
    await join(pcCh);
    await join(devCh);
    ok = report("own channel", true, `the PC and "${device.name}" both joined ${topic}`) && ok;
    const t0 = performance.now();
    await devCh.send({ type: "broadcast", event: BROADCAST_EVENT, payload: { probe: randomId() } });
    const up = await Promise.race([pcGot, new Promise<number>((_, rej) => setTimeout(() => rej(new Error("no message")), 8000))]);
    const t1 = performance.now();
    await pcCh.send({ type: "broadcast", event: BROADCAST_EVENT, payload: { probe: randomId() } });
    const down = await Promise.race([devGot, new Promise<number>((_, rej) => setTimeout(() => rej(new Error("no message")), 8000))]);
    ok = report("round trip", true, `device → PC ${(up - t0).toFixed(0)} ms, PC → device ${(down - t1).toFixed(0)} ms (via Supabase)`) && ok;
  } catch (e) {
    ok = report("own channel", false, e instanceof Error ? e.message : String(e)) && ok;
  } finally {
    await pc.removeChannel(pcCh);
    await dev.removeChannel(devCh);
  }

  // What must be refused.
  const other = topicFor("00000000-0000-0000-0000-000000000000");
  for (const [name, sb, t, priv] of [
    ["device → another device's channel", dev, other, true],
    ["device → public channel", dev, topic, false],
    ["stranger → device's channel", anon, topic, true],
    ["stranger → public channel", anon, topic, false],
  ] as const) {
    const why = await refusal(sb, t, priv);
    ok = report(name, why !== null, why === null ? "JOINED (should have been refused)" : `refused (${why})`) && ok;
  }

  // Sign-ups must be off. If they're on, this creates a user, which is deleted straight away.
  const probe = `probe-${randomId().slice(0, 8).toLowerCase()}@outcrop.invalid`;
  const { data, error } = await anon.auth.signUp({ email: probe, password: randomId() });
  if (data.user?.id) await admin.auth.admin.deleteUser(data.user.id);
  ok = report("sign-ups off", !!error, error ? `refused (${error.message})` : "a stranger could sign up: turn sign-ups off") && ok;

  await Promise.all([pc.removeAllChannels(), dev.removeAllChannels(), anon.removeAllChannels()]);
  console.log(ok ? "\nAll Supabase checks passed." : "\nSome Supabase checks failed.");
  return ok;
}
