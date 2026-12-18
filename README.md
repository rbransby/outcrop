# outcrop

A mobile-friendly web client for the local [Basalt-Ada](../basalt) server, reachable from anywhere over the internet,
with no third-party apps on the PC or phone. The web app is hosted on Vercel; messages travel over Supabase Realtime,
end-to-end encrypted; the model and your conversations stay on the PC. The design is in [PLAN.md](PLAN.md).

**Status:** M0 (the spike). On this PC, basalt, the agent and this PC's browser are checked. The Supabase and Vercel
steps below are next.

## Use it on this PC now

This needs no Supabase, no Vercel and no domain. The agent serves the web app itself on http://127.0.0.1:8787, which
only this PC can reach.

```sh
pnpm --filter @outcrop/web build   # once, and again after changing the web app
pnpm basalt                        # terminal 1: the real model (or pnpm basalt:mock for the scripted one)
pnpm agent start                   # terminal 2: add --mock if you started basalt:mock
```

Then open http://127.0.0.1:8787. The page enrols itself from the agent, so there's no link or file to open.

While you work on the web app, run `pnpm web` alongside the agent and open http://localhost:5173, which hot-reloads
and enrols itself the same way.

This PC's browser uses the same encryption and message handling as a remote device. The agent refuses requests
that don't come from this PC's own pages (it checks their Host and Origin), and it hands its key only to requests
the browser marks same-origin, so other websites can't reach it or fetch the key. Anything already running on this
PC could read the key from `data/` anyway.

## Add your phone

Once remote access is set up (below), open outcrop on this PC, choose **Add a device** at the bottom of the page,
and scan the QR code with the phone. The phone opens the hosted app and is enrolled. The agent starts serving it
straight away, with no restart and no files. On a device without a camera, use **Copy the link** instead.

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
| `pnpm agent start` | the agent: this PC's browser on http://127.0.0.1:8787, plus remote devices once set up |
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
```

### 2. Try remote mode on this PC

Restart `pnpm agent start`; it now says `remote: on`. In outcrop on this PC, choose **Add a device** and name
it, for example "laptop". Until the web app is hosted, the link points at http://localhost:5173, so run `pnpm web`
and open the link on this PC, in another browser or a private window. Then check the channel rules:

```sh
pnpm agent check-supabase   # confirms strangers and other devices are kept out
```

### 3. Vercel and your domain (for the phone)

1. Push this repo to GitHub (private is fine) and import it in Vercel:
   - set **Root Directory** to `apps/web`;
   - leave the framework on Vite;
   - add the two `VITE_SUPABASE_*` environment variables that `pnpm agent setup` printed.
2. Add `chat.<your-domain>` in Vercel's domain settings, and the CNAME record it asks for at your DNS host.
3. Set `"webUrl": "https://chat.<your-domain>"` in `data/config.json`.
4. Restart the agent, then in outcrop on this PC choose **Add a device**, name it "phone", and scan the code.
5. Turn the phone's Wi-Fi off and chat. **That's M0 done.**

Each reply shows its time to first token, how much of the prompt was cached, and how many streamed updates were lost
in transit, if any. These are the measurements M0 is for.
