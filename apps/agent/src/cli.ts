/**
 * outcrop's command line, run as `pnpm agent <command>`.
 *
 *   setup              check the Supabase project and create the PC's Supabase user
 *   enrol <name>       add a device; its enrolment link and QR code go into data/enrol-<name>.html
 *                      (--local: a device for this PC's own browser, used with `local`; needs no Supabase)
 *   check-supabase     confirm the channel rules: a device only reaches its own channel, strangers reach none
 *   check-basalt       M0's basalt checks (streaming, session cache, cancel) against the running model
 *   spike              M0's end-to-end spike: answer chats from enrolled devices over Supabase Realtime
 *   local              local mode: serve the web app and answer this PC's browser on http://127.0.0.1:8787,
 *                      with no Supabase or Vercel (creates a local device on first run)
 *
 * Options: --mock points the basalt commands at the mock engine (127.0.0.1:8081) instead of the configured basalt.
 */
import { basaltKey, loadConfig } from "./config.ts";
import type { BasaltTarget } from "./basalt.ts";

function basaltTarget(mock: boolean): BasaltTarget {
  const config = loadConfig();
  const target = { url: config.basalt.url, apiKey: basaltKey(config), model: config.basalt.model };
  return mock ? { ...target, url: "http://127.0.0.1:8081" } : target;
}

async function main(argv: string[]): Promise<number> {
  const mock = argv.includes("--mock");
  const [command, ...rest] = argv.filter((a) => !a.startsWith("--"));
  switch (command) {
    case "setup": {
      const { setup } = await import("./setup.ts");
      await setup();
      return 0;
    }
    case "enrol": {
      const { enrol } = await import("./setup.ts");
      await enrol(rest[0] ?? "device", argv.includes("--local"));
      return 0;
    }
    case "check-supabase": {
      const { checkSupabase } = await import("./check-supabase.ts");
      return (await checkSupabase()) ? 0 : 1;
    }
    case "check-basalt": {
      const { checkBasalt } = await import("./check-basalt.ts");
      return (await checkBasalt(basaltTarget(mock))) ? 0 : 1;
    }
    case "spike": {
      const { runSpike } = await import("./spike.ts");
      await runSpike(basaltTarget(mock));
      return 0;
    }
    case "local": {
      const { runLocal } = await import("./local.ts");
      await runLocal(basaltTarget(mock));
      return 0;
    }
    default:
      console.log("usage: pnpm agent <setup | enrol NAME [--local] | check-supabase | check-basalt | spike | local> [--mock]");
      return command ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
