/**
 * `setup` creates the PC's Supabase user; `enrol NAME` creates a device's user and key and hands over its enrolment link.
 *
 * Links hold a device's password and key, so they are never printed. Each goes into data/enrol-<name>.html, a page with
 * the link and its QR code, for you to open on the PC and scan with the phone. Delete the page once the device is set
 * up. (In M2 the link stops working after first use, and the page is removed on its own.)
 */
import { writeFileSync } from "node:fs";
import QRCode from "qrcode";
import { encodeEnrolment, newKeyBytes, randomBytes, randomId, toB64u } from "@outcrop/protocol";
import { DATA, ROOT, loadConfig, requireSupabase, saveConfig, type Config, type DeviceConfig } from "./config.ts";
import { adminClient, heartbeat, hex } from "./supabase.ts";
import type { SupabaseClient } from "@supabase/supabase-js";

async function createUser(admin: SupabaseClient, prefix: string, appMetadata: Record<string, string>) {
  const email = `${prefix}-${hex(6)}@outcrop.invalid`;
  const password = toB64u(randomBytes(24));
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMetadata });
  if (error || !data.user) throw new Error(`creating the Supabase user ${email} failed: ${error?.message ?? "no user returned"}`);
  return { userId: data.user.id, email, password };
}

async function writeEnrolmentPage(config: Config, device: DeviceConfig): Promise<string> {
  const link = `${config.webUrl.replace(/\/+$/, "")}/#e=${encodeEnrolment({
    deviceId: device.id, email: device.email, password: device.password, key: device.key,
  })}`;
  const svg = await QRCode.toString(link, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
  const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const page = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Enrol ${esc(device.name)}: outcrop</title>
<style>body{font:16px system-ui;margin:2rem auto;max-width:36rem;padding:0 1rem}svg{width:min(90vw,26rem);height:auto}
a{word-break:break-all;font-size:.75rem}p.warn{color:#a40}</style>
<h1>Enrol “${esc(device.name)}”</h1>
<p>Scan with the device's camera, or open the link in the browser you want to enrol.</p>
${svg}
<p><a href="${esc(link)}">${esc(link)}</a></p>
<p class="warn">This page holds the device's sign-in and key. Delete it once the device is set up.</p>`;
  const path = `${DATA}enrol-${device.name.replace(/[^a-z0-9-]/gi, "_")}.html`;
  writeFileSync(path, page);
  return path;
}

async function addDevice(config: Config, admin: SupabaseClient, name: string): Promise<DeviceConfig> {
  if (config.devices.some((d) => d.name === name)) throw new Error(`a device named "${name}" already exists`);
  const id = randomId();
  const user = await createUser(admin, "device", { outcrop_role: "device", device_id: id });
  const device: DeviceConfig = { id, name, ...user, key: toB64u(newKeyBytes()) };
  config.devices.push(device);
  saveConfig(config);
  const page = await writeEnrolmentPage(config, device);
  console.log(`Added device "${name}". Its enrolment page: ${page}`);
  return device;
}

function writeWebEnv(s: Config["supabase"]): void {
  // Only public values: the project URL and the publishable key, which the web app ships to every browser anyway.
  writeFileSync(`${ROOT}apps/web/.env.local`, `VITE_SUPABASE_URL=${s.url}\nVITE_SUPABASE_PUBLISHABLE_KEY=${s.publishableKey}\n`);
}

export async function setup(): Promise<void> {
  const config = loadConfig();
  const s = requireSupabase(config);
  const admin = adminClient(s);

  await heartbeat(admin);
  console.log("Supabase: reachable, secret key works, setup.sql has been run.");

  if (config.pc) {
    console.log(`PC user: already set up (${config.pc.email}).`);
  } else {
    config.pc = await createUser(admin, "pc", { outcrop_role: "pc" });
    saveConfig(config);
    console.log(`PC user: created (${config.pc.email}).`);
  }

  console.log(config.devices.length
    ? `Devices: ${config.devices.map((d) => d.name).join(", ")}. Add another with: pnpm agent enrol NAME`
    : "No devices yet. Enrol this PC's browser with: pnpm agent enrol desktop");

  writeWebEnv(s);
  console.log(`Wrote apps/web/.env.local for local development.
For Vercel, set these two environment variables on the project (both are public values):
  VITE_SUPABASE_URL=${s.url}
  VITE_SUPABASE_PUBLISHABLE_KEY=${s.publishableKey}
Enrolment links point at ${config.webUrl}. Change "webUrl" in data/config.json once the site is on your domain.`);
}

export async function enrol(name: string): Promise<void> {
  const config = loadConfig();
  const admin = adminClient(requireSupabase(config));
  if (!config.pc) throw new Error("Run `pnpm agent setup` first.");
  await addDevice(config, admin, name);
}
