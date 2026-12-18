/**
 * `setup` creates the PC's Supabase user; `enrol NAME` creates a device's user and key and hands over its enrolment link;
 * `enrol NAME --local` creates a device for this PC's own browser, which talks to `pnpm agent local` without Supabase.
 *
 * Links hold a device's password and key, so they are never printed. Each goes into data/enrol-<name>.html, a page with
 * the link (and, for remote devices, its QR code), for you to open on the PC. Delete the page once the device is set
 * up. (In M2 the link stops working after first use, and the page is removed on its own.)
 */
import { writeFileSync } from "node:fs";
import QRCode from "qrcode";
import { encodeEnrolment, newKeyBytes, randomBytes, randomId, toB64u } from "@outcrop/protocol";
import { DATA, ROOT, loadConfig, requireSupabase, saveConfig, type Config, type DeviceConfig } from "./config.ts";
import { adminClient, heartbeat, hex } from "./supabase.ts";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Where `pnpm agent local` serves the built web app. */
export const LOCAL_URL = "http://127.0.0.1:8787";
/** Where `pnpm web` serves the web app while developing. */
export const DEV_URL = "http://localhost:5173";

async function createUser(admin: SupabaseClient, prefix: string, appMetadata: Record<string, string>) {
  const email = `${prefix}-${hex(6)}@outcrop.invalid`;
  const password = toB64u(randomBytes(24));
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMetadata });
  if (error || !data.user) throw new Error(`creating the Supabase user ${email} failed: ${error?.message ?? "no user returned"}`);
  return { userId: data.user.id, email, password };
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

async function writeEnrolmentPage(config: Config, device: DeviceConfig): Promise<string> {
  const fragment = `#e=${encodeEnrolment({
    deviceId: device.id, email: device.email, password: device.password, key: device.key, local: device.local === true,
  })}`;
  let body: string;
  if (device.local) {
    body = `<p>Open the link for the way you run the web app, in the browser you want to enrol. Each address keeps its
own enrolment, so use the same one each time.</p>
<p><b>Built app</b>, served by <code>pnpm agent local</code>:<br><a href="${esc(LOCAL_URL + "/" + fragment)}">${esc(LOCAL_URL)}/#e=…</a></p>
<p><b>Dev server</b>, <code>pnpm web</code> with <code>pnpm agent local</code> running:<br><a href="${esc(DEV_URL + "/" + fragment)}">${esc(DEV_URL)}/#e=…</a></p>`;
  } else {
    const link = `${config.webUrl.replace(/\/+$/, "")}/${fragment}`;
    const svg = await QRCode.toString(link, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
    body = `<p>Scan with the device's camera, or open the link in the browser you want to enrol.</p>
${svg}
<p><a href="${esc(link)}">${esc(link)}</a></p>`;
  }
  const page = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Enrol ${esc(device.name)}: outcrop</title>
<style>body{font:16px system-ui;margin:2rem auto;max-width:36rem;padding:0 1rem}svg{width:min(90vw,26rem);height:auto}
a{word-break:break-all}p.warn{color:#a40}</style>
<h1>Enrol “${esc(device.name)}”${device.local ? " (this PC)" : ""}</h1>
${body}
<p class="warn">This page holds the device's ${device.local ? "key" : "sign-in and key"}. Delete it once the device is set up.</p>`;
  const path = `${DATA}enrol-${device.name.replace(/[^a-z0-9-]/gi, "_")}.html`;
  writeFileSync(path, page);
  return path;
}

function checkName(config: Config, name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,31}$/.test(name)) throw new Error("a device name is letters, digits and dashes, up to 32");
  if (config.devices.some((d) => d.name === name)) throw new Error(`a device named "${name}" already exists`);
}

async function addRemoteDevice(config: Config, admin: SupabaseClient, name: string): Promise<DeviceConfig> {
  checkName(config, name);
  const id = randomId();
  const user = await createUser(admin, "device", { outcrop_role: "device", device_id: id });
  const device: DeviceConfig = { id, name, ...user, key: toB64u(newKeyBytes()) };
  config.devices.push(device);
  saveConfig(config);
  console.log(`Added device "${name}". Its enrolment page: ${await writeEnrolmentPage(config, device)}`);
  return device;
}

/** Adds a device for this PC's browser: a key, no Supabase user. Returns the device and its enrolment page's path. */
export async function addLocalDevice(config: Config, name: string): Promise<{ device: DeviceConfig; page: string }> {
  checkName(config, name);
  const device: DeviceConfig = { id: randomId(), name, userId: "", email: "", password: "", key: toB64u(newKeyBytes()), local: true };
  config.devices.push(device);
  saveConfig(config);
  return { device, page: await writeEnrolmentPage(config, device) };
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

  const remote = config.devices.filter((d) => !d.local);
  console.log(remote.length
    ? `Devices: ${remote.map((d) => d.name).join(", ")}. Add another with: pnpm agent enrol NAME`
    : "No remote devices yet. Enrol this PC's browser with: pnpm agent enrol desktop");

  writeWebEnv(s);
  console.log(`Wrote apps/web/.env.local for local development.
For Vercel, set these two environment variables on the project (both are public values):
  VITE_SUPABASE_URL=${s.url}
  VITE_SUPABASE_PUBLISHABLE_KEY=${s.publishableKey}
Enrolment links point at ${config.webUrl}. Change "webUrl" in data/config.json once the site is on your domain.`);
}

export async function enrol(name: string, local: boolean): Promise<void> {
  const config = loadConfig();
  if (local) {
    const { page } = await addLocalDevice(config, name);
    console.log(`Added local device "${name}". Its enrolment page: ${page}`);
    return;
  }
  const admin = adminClient(requireSupabase(config));
  if (!config.pc) throw new Error("Run `pnpm agent setup` first.");
  await addRemoteDevice(config, admin, name);
}
