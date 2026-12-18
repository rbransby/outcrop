# outcrop

A mobile-friendly web client for the local [Basalt-Ada](../basalt) server, reachable from anywhere over the internet,
with no third-party apps on the PC or phone. The web app is hosted on Vercel; messages travel over Supabase Realtime,
end-to-end encrypted; the model and your conversations stay on the PC. The design is in [PLAN.md](PLAN.md).

**Status:** M0 (the spike). On this PC, basalt, the agent's side and local mode are checked. The Supabase and Vercel
steps below are next.

## Local mode: try it on this PC now

Local mode needs no Supabase, no Vercel and no domain. The agent serves the web app itself on
http://127.0.0.1:8787, which only this PC can reach.

```sh
pnpm --filter @outcrop/web build   # once, and again after changing the web app
pnpm basalt                        # terminal 1: the real model (or pnpm basalt:mock for the scripted one)
pnpm agent local                   # terminal 2: add --mock if you started basalt:mock
```

The first `pnpm agent local` creates a device called "this-pc" and writes `data/enrol-this-pc.html`. Open that
page and click the first link. Your browser is then enrolled and goes straight to http://127.0.0.1:8787 from then on.
Delete the page afterwards, because it holds the device's key.

While you work on the web app, run `pnpm web` alongside `pnpm agent local` and use the page's second link
(http://localhost:5173), which hot-reloads. Each address keeps its own enrolment, so stick to one per browser.

Local mode uses the same encryption and the same message handling as remote mode. It also refuses requests that
don't come from this PC's own browser pages (by checking their Host and Origin), so other websites can't reach it.
More local devices: `pnpm agent enrol NAME --local`.

## Layout

```
apps/agent         the PC side (Node 24 runs the TypeScript directly) and the `pnpm agent` CLI
apps/web           the web app (Vite + React), deployed to Vercel from this folder
packages/protocol  the encryption, envelope and message types, shared by both
supabase/setup.sql the channel rules and heartbeat table, run once in the Supabase SQL editor
scripts/basalt.ps1 starts basalt for outcrop, with the API key in data/basalt.key
data/              secrets and local state: config.json, basalt.key, enrolment pages (gitignored)
```

## Everyday commands

| Command | What it does |
|---|---|
| `pnpm install` | install dependencies |
| `pnpm basalt` | start basalt with the real model (`../basalt/basalt_config.json`, port 8080; loads in about 15 s) |
| `pnpm basalt:mock` | start basalt's scripted mock engine on port 8081, with no GPU needed |
| `pnpm test` | unit tests, plus an end-to-end test of the PC side if the mock engine is running |
| `pnpm typecheck` | type-check every package |
| `pnpm agent check-basalt` | M0's basalt checks: streaming, the session cache, cancel on disconnect |
| `pnpm agent local` | local mode: the web app and chat on http://127.0.0.1:8787, no Supabase needed |
| `pnpm web` | the web app at http://localhost:5173 |

## M0: what's left

### 1. Supabase (about 10 minutes, in the dashboard)

1. Create a project on the free plan, in the region nearest you.
2. **Authentication → Sign In / Providers:** turn off "Allow new users to sign up".
3. **Realtime → Settings:** turn off "Allow public access".
4. **SQL Editor:** paste [`supabase/setup.sql`](supabase/setup.sql) and run it.
5. **Project Settings → API Keys:** copy the project URL, the publishable key and the secret key into the `supabase`
   section of `data/config.json`. That file is gitignored, and the secret key must never leave this PC.

Then:

```sh
pnpm agent setup            # checks the project, creates the PC's Supabase user
pnpm agent enrol desktop    # a device for this PC's browser; writes data/enrol-desktop.html
pnpm agent check-supabase   # confirms strangers and other devices are kept out
```

### 2. Try remote mode on this PC

Run these in three terminals:

```sh
pnpm basalt
pnpm agent spike
pnpm web
```

Then open `data/enrol-desktop.html` and click its link. Delete the page afterwards, because it holds the device's
sign-in and key.

### 3. Vercel and your domain (for the phone)

1. Push this repo to GitHub (private is fine) and import it in Vercel:
   - set **Root Directory** to `apps/web`;
   - leave the framework on Vite;
   - add the two `VITE_SUPABASE_*` environment variables that `pnpm agent setup` printed.
2. Add `chat.<your-domain>` in Vercel's domain settings, and the CNAME record it asks for at your DNS host.
3. Set `"webUrl": "https://chat.<your-domain>"` in `data/config.json`.
4. Run `pnpm agent enrol phone`, open `data/enrol-phone.html` on the PC, and scan the QR code with the phone.
5. Turn the phone's Wi-Fi off and chat. **That's M0 done.**

Each reply shows its time to first token, how much of the prompt was cached, and how many streamed updates were lost
in transit, if any. These are the measurements M0 is for.
