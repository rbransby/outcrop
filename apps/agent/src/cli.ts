/**
 * outcrop's command line, run as `pnpm agent <command>`.
 *
 *   start              run the agent: this PC's browser on http://127.0.0.1:8787 (it enrols itself; "Add a device"
 *                      there enrols a phone), plus remote devices over Supabase once remote access is set up
 *   setup              check the Supabase project and create the PC's Supabase user (once, for remote access)
 *   enrol <name>       add a remote device from the command line; its link and QR code go into data/enrol-<name>.html
 *   check-supabase     confirm the channel rules: a device only reaches its own channel, strangers reach none
 *   check-basalt       M0's basalt checks (streaming, session cache, cancel) against the running model
 *
 * Options: --mock points the basalt commands at the mock engine (127.0.0.1:8081) instead of the configured basalt.
 * `local` and `spike` are older names for `start`.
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
    case "start":
    case "local":
    case "spike": {
      const { runAgent } = await import("./agent.ts");
      await runAgent(basaltTarget(mock));
      return 0;
    }
    case "setup": {
      const { setup } = await import("./setup.ts");
      await setup();
      return 0;
    }
    case "enrol": {
      if (!rest[0]) throw new Error("usage: pnpm agent enrol NAME");
      const { enrol } = await import("./setup.ts");
      await enrol(rest[0]);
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
    default:
      console.log("usage: pnpm agent <start | setup | enrol NAME | check-supabase | check-basalt> [--mock]");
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
