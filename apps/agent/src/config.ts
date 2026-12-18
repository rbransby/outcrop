/**
 * The agent's settings and secrets, in data/config.json (gitignored). You fill in `supabase`; `pc` and `devices`
 * are written by `outcrop setup` and `outcrop enrol`.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const DATA = `${ROOT}data/`;
export const CONFIG_PATH = `${DATA}config.json`;

export interface DeviceConfig {
  /** Outcrop's own id for the device; also the `d` of its envelopes. */
  id: string;
  name: string;
  /** The device's Supabase user. Its channel is `outcrop:<userId>`. */
  userId: string;
  email: string;
  password: string;
  /** The shared AES-256-GCM key, base64url. */
  key: string;
  /** Talks to `pnpm agent local` on this PC instead of through Supabase; has no Supabase user (userId, email and password are empty). */
  local?: boolean;
}

export interface Config {
  supabase: { url: string; publishableKey: string; secretKey: string };
  /** Where the web app is served; enrolment links point here. */
  webUrl: string;
  basalt: { url: string; keyFile: string; model: string };
  pc?: { userId: string; email: string; password: string };
  devices: DeviceConfig[];
}

const TEMPLATE: Config = {
  supabase: { url: "https://YOUR-PROJECT.supabase.co", publishableKey: "sb_publishable_...", secretKey: "sb_secret_..." },
  webUrl: "http://localhost:5173",
  basalt: { url: "http://127.0.0.1:8080", keyFile: "data/basalt.key", model: "qwen4" },
  devices: [],
};

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(CONFIG_PATH, JSON.stringify(TEMPLATE, null, 2) + "\n");
    console.log(`Created ${CONFIG_PATH}. Fill in its "supabase" section before using the Supabase commands (see README.md).`);
  }
  const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8")) as Config;
  config.devices ??= [];
  return config;
}

export function saveConfig(config: Config): void {
  writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

export function requireSupabase(config: Config): Config["supabase"] {
  const s = config.supabase;
  if (!s?.url?.startsWith("https://") || s.url.includes("YOUR-PROJECT") || !s.publishableKey || s.publishableKey.endsWith("...")
      || !s.secretKey || s.secretKey.endsWith("...")) {
    throw new Error(`Fill in "supabase" in ${CONFIG_PATH}: the project URL, the publishable key and the secret key.`);
  }
  return s;
}

export function basaltKey(config: Config): string {
  const path = config.basalt.keyFile.match(/^[A-Za-z]:|^\//) ? config.basalt.keyFile : ROOT + config.basalt.keyFile;
  if (!existsSync(path)) throw new Error(`No basalt API key at ${path}. Start basalt once with scripts/basalt.ps1, which creates it.`);
  return readFileSync(path, "utf8").split(/\r?\n/)[0]!.trim();
}
