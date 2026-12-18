/**
 * Devices and the PC's Supabase user.
 *
 *   `setup`        checks the Supabase project and creates the PC's Supabase user.
 *   Add a device   (in the app on this PC) creates a remote device and shows its enrolment link as a QR code.
 *   `enrol NAME`   the same from the command line; the link goes into data/enrol-<name>.html, never to the terminal.
 *
 * This PC's own browser needs none of this: it enrols itself from the running agent (see agent.ts).
 * Links hold a device's password and key. In M2 a link stops working after first use.
 */
import { writeFileSync } from "node:fs";
import QRCode from "qrcode";
import { DEVICE_NAME, encodeEnrolment, newKeyBytes, randomBytes, randomId, toB64u, type DeviceAdded } from "@outcrop/protocol";
import { DATA, ROOT, loadConfig, requireSupabase, saveConfig, type Config, type DeviceConfig } from "./config.ts";
import { adminClient, heartbeat, hex } from "./supabase.ts";
import type { SupabaseClient } from "@supabase/supabase-js";

/** Where the agent serves the built web app to this PC's browser. */
export const LOCAL_URL = "http://127.0.0.1:8787";

async function createUser(admin: SupabaseClient, prefix: string, appMetadata: Record<string, string>) {
  const email = `${prefix}-${hex(6)}@outcrop.invalid`;
  const password = toB64u(randomBytes(24));
  const { data, error } = await admin.auth.admin.createUser({ email, password, email_confirm: true, app_metadata: appMetadata });
  if (error || !data.user) throw new Error(`creating the Supabase user ${email} failed: ${error?.message ?? "no user returned"}`);
  return { userId: data.user.id, email, password };
}

function checkName(config: Config, name: string): void {
  if (!DEVICE_NAME.test(name)) throw new Error("A device name is letters, digits and dashes, up to 32.");
  if (config.devices.some((d) => d.name === name)) throw new Error(`There's already a device called "${name}".`);
}

/** A remote device's enrolment link, at the hosted web app. */
function remoteLink(config: Config, device: DeviceConfig): string {
  const e = encodeEnrolment({ deviceId: device.id, email: device.email, password: device.password, key: device.key });
  return `${config.webUrl.replace(/\/+$/, "")}/#e=${e}`;
}

/** Why a remote link won't open on another device yet, if it won't. */
function linkWarning(config: Config): string | undefined {
  let host: string;
  try {
    host = new URL(config.webUrl).hostname;
  } catch {
    return `"webUrl" in data/config.json isn't a web address, so this link won't open.`;
  }
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) {
    return `This link points at ${config.webUrl}, which only this PC can open. Once the web app is hosted, set "webUrl" `
      + "in data/config.json to its address, restart the agent, and add the device again.";
  }
  return undefined;
}

/** Creates a remote device: its own Supabase user (through the admin API) and a fresh key. */
export async function addRemoteDevice(config: Config, admin: SupabaseClient, name: string): Promise<DeviceConfig> {
  checkName(config, name);
  const id = randomId();
  const user = await createUser(admin, "device", { outcrop_role: "device", device_id: id });
  const device: DeviceConfig = { id, name, ...user, key: toB64u(newKeyBytes()) };
  config.devices.push(device);
  saveConfig(config);
  return device;
}

/** What the app shows to enrol a remote device: its link, and the link as a QR code. */
export async function deviceAdded(config: Config, device: DeviceConfig): Promise<DeviceAdded> {
  const link = remoteLink(config, device);
  const qrSvg = await QRCode.toString(link, { type: "svg", errorCorrectionLevel: "M", margin: 2 });
  const added: DeviceAdded = { name: device.name, link, qrSvg };
  const warning = linkWarning(config);
  if (warning) added.warning = warning;
  return added;
}

/** Adds a device for this PC's own browser: a key, no Supabase user. */
export function addLocalDevice(config: Config, name: string): DeviceConfig {
  checkName(config, name);
  const device: DeviceConfig = { id: randomId(), name, userId: "", email: "", password: "", key: toB64u(newKeyBytes()), local: true };
  config.devices.push(device);
  saveConfig(config);
  return device;
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

async function writeEnrolmentPage(added: DeviceAdded): Promise<string> {
  const page = `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer">
<title>Enrol ${esc(added.name)}: outcrop</title>
<style>body{font:16px system-ui;margin:2rem auto;max-width:36rem;padding:0 1rem}svg{width:min(90vw,26rem);height:auto}
a{word-break:break-all;font-size:.75rem}p.warn{color:#a40}</style>
<h1>Enrol “${esc(added.name)}”</h1>
<p>Scan with the device's camera, or open the link in the browser you want to enrol.</p>
${added.qrSvg}
<p><a href="${esc(added.link)}">${esc(added.link)}</a></p>
${added.warning ? `<p class="warn">${esc(added.warning)}</p>` : ""}
<p class="warn">This page holds the device's sign-in and key. Delete it once the device is set up.</p>`;
  const path = `${DATA}enrol-${added.name}.html`;
  writeFileSync(path, page);
  return path;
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
  console.log(`${remote.length ? `Remote devices: ${remote.map((d) => d.name).join(", ")}.` : "No remote devices yet."} `
    + `To add one, run pnpm agent start, open ${LOCAL_URL} on this PC and choose "Add a device".`);

  writeWebEnv(s);
  console.log(`Wrote apps/web/.env.local for local development.
For Vercel, set these two environment variables on the project (both are public values):
  VITE_SUPABASE_URL=${s.url}
  VITE_SUPABASE_PUBLISHABLE_KEY=${s.publishableKey}
Enrolment links point at ${config.webUrl}. Change "webUrl" in data/config.json once the site is on your domain.`);
}

/** `enrol NAME`: the command-line way to add a remote device (the app's "Add a device" is easier). */
export async function enrol(name: string): Promise<void> {
  const config = loadConfig();
  const admin = adminClient(requireSupabase(config));
  if (!config.pc) throw new Error("Run `pnpm agent setup` first.");
  const device = await addRemoteDevice(config, admin, name);
  const page = await writeEnrolmentPage(await deviceAdded(config, device));
  console.log(`Added device "${name}". Its enrolment page: ${page}
(Easier next time: in outcrop on this PC, choose "Add a device" and scan the code it shows.)
A running agent picks up the new device when it restarts.`);
}
