# Outcrop: plan

Outcrop is the everyday client for the Basalt-Ada server in `../basalt`. It's a mobile-friendly web app at
`https://chat.<your-domain>` that works from any browser on any network. Nothing is installed on the phone, and no
third-party apps run on the PC:
- **Vercel** hosts the web app.
- **Supabase Realtime** carries the messages between the browser and the PC, end-to-end encrypted.
- The model, its replies and all history stay on the PC.

Status: **M0 in progress.** Done on the PC:
- basalt checks: streaming with thinking, session-cache reuse, cancel on disconnect;
- the mock engine;
- the protocol package (encryption, replay protection, enrolment links) with tests;
- the agent (`pnpm agent start`) and the web page;
- an end-to-end test of the PC side;
- this PC's browser chats with basalt with no Supabase or Vercel, and enrols itself; checked in headless Chrome
  on both the built app and the dev server;
- "Add a device" on this PC's page creates a remote device and shows its QR code (checked up to the Supabase call,
  which waits on the project).

Left: the Supabase project, the Vercel deploy and the phone test (see README.md).

## Decisions so far

| Topic | Decision |
|---|---|
| Reachability | The PC connects *out* to Supabase Realtime, which works behind CGNAT. No VPS, no open ports, no router changes |
| Hosting | Vercel serves the static web app at `chat.<your-domain>`, using a domain you already own |
| Stack | TypeScript end to end |
| v1 scope | Chat only: no attachments, no model controls |
| Basalt's process | v1 assumes basalt is running, and says so when it isn't. Starting and stopping it comes later (M4) |

---

## 1. Starting point

### Basalt (`D:\dev\basalt`: Basalt-Ada, rebased on upstream v0.8.0, prebuilt Windows binaries)

| Useful | Where |
|---|---|
| OpenAI-compatible API, with streamed `reasoning_content` for thinking | `serve/api/openai.py` |
| `--api-key-file` (Bearer or `x-api-key`). The key can't go in the config file | `serve/security.py`, `serve/config.py:281` |
| `session_id`, which ties a conversation to a slot so its KV cache gets reused | `docs/running.md:75` |
| `/v1/answer_now`, `/health` with load %, `/v1/status` | `serve/handler.py` |
| `--mock-engine` with scripted answers, for building without loading a model | config schema, `server.mock-engine` |

| Missing | So outcrop must |
|---|---|
| Basalt **cancels a reply when its client disconnects** (`serve/handler_chat.py:74`) | own every generation on the PC, apart from any browser |
| Stored history: the built-in chat keeps it in `sessionStorage` | keep conversations in SQLite on the PC |
| Auth beyond one shared key | keep basalt on 127.0.0.1 and put its own device auth in front |

Outcrop stays **outside the basalt fork**, so the fork's diff stays small and rebasing on upstream stays easy.

### Home network (checked 2026-12-18)

| Check | Result |
|---|---|
| Traceroute, hop 2 | in `100.64.0.0/10`: **very likely CGNAT**, so no inbound IPv4 |
| IPv6 | none |
| UPnP on the router | no answer |

Nothing on the internet can open a connection to this PC. The PC has to connect out, which is what Supabase Realtime allows.

---

## 2. Architecture

```
 browser on a phone / laptop / the desktop, any network
     │ ① loads the app (static files)              │ ② encrypted messages over a WebSocket
     ▼                                              ▼
 Vercel: chat.<domain>                          Supabase Realtime: one private channel per device
 a static Vite build, no server code                ▲
                                                    │ ③ an outbound WebSocket from the PC (works through CGNAT)
                                          outcrop agent (on the GPU PC)
                                            • decrypts messages, answers requests, owns every run
                                            • conversations in SQLite
                                                    │ http://127.0.0.1:8080, API key, stream:true, session_id
                                          basalt serve (127.0.0.1 only, never exposed)
```

Vercel only ever serves the app's files. Supabase only passes on messages it can't read. The PC accepts no inbound connections.

**Local mode** (built in M0, ahead of plan) skips both services for the PC's own browser. The agent serves
the built app on http://127.0.0.1:8787, along with two routes: `GET /local/events` (server-sent events, PC to browser)
and `POST /local/send` (browser to PC). The envelopes are the same encrypted ones, handled by the same code, so the
web app differs only in its transport. The enrolment says which transport a device uses. One agent process
serves both: this PC's browser always, and remote devices once Supabase is set up.

### Why this split

| Option | Verdict |
|---|---|
| Vercel alone | **No.** Its functions gained WebSockets in 2026, but each connection closes when the function hits its time limit (5 minutes by default). The browser and the PC can also land on different instances that share no memory, so Vercel has no way to join them. Vercel's own guidance is to use an external pub/sub service for this. |
| Supabase alone | Realtime does the hard part, but Supabase isn't a web host for an app on your own domain. |
| **Vercel (app) + Supabase Realtime (messages)** | **Chosen.** $0 on the free tiers, no server to patch, and works through CGNAT. |
| Your own relay on a VPS | Kept as a fallback in case Supabase's free tier ever gets in the way: about $5 a month and a simpler protocol, but a server to maintain. |

### Why the PC runs an agent, rather than a page talking to basalt
1. **Replies survive the phone dropping off.** The agent holds basalt's connection, so a phone that locks or loses
   signal mid-reply misses nothing. It catches up when it comes back.
2. **One history for every device,** in SQLite on the PC.
3. **Basalt's key, the model and your conversations never leave the PC** (except as ciphertext in transit).

---

## 3. Security and privacy

| Who | Can see | Can't see |
|---|---|---|
| Vercel | page loads (IP address, time) | anything you type or get back |
| Supabase | that a device and the PC exchanged messages: when, how many, how big | the contents, which are AES-256-GCM encrypted with keys that exist only on your devices and the PC |
| Anyone else | the app's public files | the channels, which are private and RLS-checked with sign-ups off, so they can't sign in or join |

- **Enrol a device by QR code, from the PC's own page.**
  1. In outcrop on the PC, **Add a device** sends an encrypted `devices.add` request to the agent. The agent accepts
     it only from a local device, i.e. this PC's own browser, never from a remote one.
  2. The agent makes the device its own Supabase user (through the admin API, using the secret key that stays on the
     PC) and a random 256-bit key, and starts serving its channel.
  3. The page shows a QR code that opens `https://chat.<domain>/#e=<device id, credentials, key>`. The part after
     `#` never leaves the browser, so Vercel never sees it.
  4. You scan it, and the device signs in and keeps its key (in M2, as a non-extractable WebCrypto key).
  - The hosted site can't enrol a device by itself, because anyone can open it. The PC's screen is the approval.
  - This PC's own browser needs no QR: it enrols itself from the agent over loopback (see Local mode, below).
- **Single use.** On the device's first connection, the PC swaps the device's Supabase password and key for fresh
  ones, sent under the old key. After that, a photo of the QR is useless. A QR nobody uses expires after 10 minutes.
- **Revoke** with `outcrop devices revoke phone`. This deletes the device's Supabase user and forgets its key.
- **Supabase locked down:**
  - sign-ups off;
  - Realtime's "Allow public access" off, so every channel is private;
  - RLS on `realtime.messages`: a device can only use `outcrop:<its own user id>`, and the PC's user can use any
    `outcrop:*` channel.
  - The plan doesn't depend on whether the secret key bypasses Realtime RLS, which isn't confirmed. The PC signs in as
    an ordinary user and has its own policy.
- **Replay protection:** every message carries a counter, and the receiver drops anything that isn't newer than the
  last message it accepted.
- **Basalt** stays on 127.0.0.1 behind `--api-key-file`.
- **Local mode** listens on 127.0.0.1 only and accepts a request only when its Host is a loopback name (which stops
  DNS rebinding) and its Origin, if it has one, is a loopback page. `/local/send` also needs `application/json`,
  which a cross-site page can't send without a CORS preflight, and the server never grants one. Behind those checks,
  a local device still needs its key, just like a remote one.
  - This PC's browser enrols itself: an unenrolled page on a loopback address fetches `/local/enrolment`. The agent
    answers only requests the browser marks `Sec-Fetch-Site: same-origin`, and sends no CORS headers, so no other
    site can fetch the key, frame it or navigate to it. A program already running on the PC could take the key, but
    it could read `data/` anyway. Other Windows accounts on the same PC share loopback, so they could take it too.
- **Trust in the served code:** the JavaScript Vercel serves handles your keys. Deploy only from your own repo, and
  turn on 2FA for GitHub, Vercel and Supabase.
- No passkeys in v1: having an enrolled device is the login, as with any app you stay signed in to. A Face ID app lock
  (WebAuthn, checked by the PC over the channel) can come later.

---

## 4. Protocol over the channel

Every message on the wire is `{ v: 1, dev, n, ct }`: device id, counter, and AES-GCM ciphertext. The messages inside
come in three kinds:

| Kind | Shape | Used for |
|---|---|---|
| request | `{ t: "req", id, op, args }` | `conversations.list`, `conversation.get`, `conversation.create`, `conversation.rename`, `conversation.delete`, `message.send`, `run.cancel`, `run.answerNow`, `run.resume`, `status` |
| response | `{ t: "res", id, ok, data \| error }` | the answer to a request |
| event | `{ t: "ev", kind, … }` | `run.delta {runId, seq, reasoning?, content?}`, `run.done`, `conversation.changed`, `basalt.status` |

- **Runs:** the agent owns each generation. It saves deltas to SQLite as they arrive and keeps going whatever the
  phone does. Every device watching the conversation gets the deltas, so the desktop and the phone stay in step.
- **Broadcast is fire-and-forget:** it doesn't guarantee delivery and doesn't replay what you missed. So:
  - Requests carry an id and are retried. The agent treats a repeated id as the same request, so a retried send
    doesn't post twice.
  - A device that sees a gap in `seq`, or wakes from sleep, sends `run.resume {runId, fromSeq}`, and the agent replays
    from there.
- **Batching:** deltas go out every ~150 ms rather than per token, so no more than about 7 messages a second per device.
- **Chunking:** anything over ~200 KB, such as a long conversation, is sent in parts. The free plan's limit is 256 KB
  per message.
- **Presence:** the agent tracks presence on every device channel, so the app shows "PC online" or "PC offline" at
  once. The app itself comes from Vercel, so it still loads when the PC is off.
- **Testable without Supabase:** the same protocol runs over an in-memory transport in tests, which can drop,
  duplicate and reorder messages on purpose.

---

## 5. One-time setup (dashboards only, no CLIs)

**Supabase**
1. Create a project on the free plan, in the region nearest you.
2. Auth: turn sign-ups off, and create one user for the PC.
3. Realtime settings: turn "Allow public access" off.
4. Run `supabase/setup.sql` in the SQL editor. It adds the RLS policies and a heartbeat table. The policies, roughly:
   ```sql
   create policy outcrop_read on realtime.messages for select to authenticated
     using (realtime.topic() = 'outcrop:' || auth.uid() or auth.uid() = '<pc user id>');
   create policy outcrop_write on realtime.messages for insert to authenticated
     with check (realtime.topic() = 'outcrop:' || auth.uid() or auth.uid() = '<pc user id>');
   ```
5. Copy the keys:
   - the project URL and the **publishable** key go into the web app's build settings on Vercel;
   - the **secret** key and the PC user's password go only into `data/config.json` on the PC.

**Vercel**
1. Import the repo (private on GitHub is fine), with root `apps/web` and framework Vite. Every push to `main` deploys.
2. Add `chat.<domain>` in Vercel, and the CNAME record it asks for at your DNS host.

### Free-tier limits

| Limit | Figure | How outcrop stays inside it |
|---|---|---|
| Realtime messages | 2 million a month, with no overage on the free plan | ~150 ms batching makes a 1-minute reply about 400 messages: roughly 80 to 160 such replies a day, depending on how Supabase counts them (M0 measures it) |
| Messages per second | 100 (projects far over can be suspended) | batching, plus the agent capping its own send rate |
| Message size | 256 KB | chunking |
| Concurrent clients | 200 | one person uses a handful |
| Pausing | after 7 days of low **database** activity; open connections don't count | the agent writes a heartbeat row daily. If the PC is off for over a week, restore the project in the dashboard |
| Vercel Hobby | personal, non-commercial use | it is personal use |

---

## 6. Stack

TypeScript end to end, as a pnpm workspace. Node 24 and pnpm are already on the PC.

```
outcrop/
  apps/web           Vite + React + TS, Tailwind, TanStack Query, supabase-js, WebCrypto; built as static files for Vercel
  apps/agent         Node 24 + TS on the PC: supabase-js (Realtime), better-sqlite3 + Drizzle, zod, the basalt client,
                     and the `outcrop` CLI: start | enrol | devices | remote on|off | doctor
  packages/protocol  zod schemas, the envelope, encryption and chunking: the same code in the browser and the agent
  supabase/setup.sql
  data/              outcrop.db, config.json (secret key), logs/  (gitignored)
```

- No server code on Vercel at all, so Vercel never touches conversation data.
- Why TypeScript: the protocol and crypto code is shared between the browser and the agent, WebCrypto is built into
  both, and supabase-js is first-class in both.

### Data model (SQLite on the PC)

| Table | Columns |
|---|---|
| `devices` | id, name, supabase_user_id, key, counter_in, counter_out, status (pending, active, revoked), created_at, last_seen_at |
| `conversations` | id, title, system_prompt, settings_json (reasoning effort, temperature…), pinned, archived, created_at, updated_at |
| `messages` | id, conversation_id, parent_id (for edit/regenerate branches later), role, content, reasoning, status (streaming, complete, cancelled, error), last_seq, usage_json, timings_json, created_at |

---

## 7. Milestones (v1 = chat only)

### M0: Spike (about a day)
- Do the §5 setup: the Supabase project, the Vercel project and the CNAME.
- Write `../basalt/basalt_config.json` for Qwen4-35B-A3B on the 16 GB card, and run it with `--api-key-file`.
  Check that streaming returns `reasoning_content`, that `session_id` reuses the cache, and that `--mock-engine` works.
- Throwaway end-to-end test: the agent signs in as the PC user and joins a private channel. A bare test page on
  Vercel, signed in as a test device, sends "hi", and the agent streams a basalt reply back.
- Check the RLS: a device can't join another device's channel, and an anonymous client can't join anything.
- Measure the time to the first token from the phone, and how Supabase counts the messages (on its usage page).
- **Done when:** a phone on mobile data, with Wi-Fi off, gets a streamed reply from basalt at `chat.<domain>`.
- **Measured on 2026-12-18** (Qwen4-35B-A3B NVFP4, `kv: int8`, 32K context, RTX 4070 Ti SUPER):
  - **Load:** 15 s; 9.1 GiB on the GPU, 10.5 GiB in RAM.
  - **Speed:** the first token in 0.13 s, then about 179 tok/s.
  - **Session cache:** a second turn had 2,985 of 3,002 prompt tokens cached, so its first token came in 0.08 s
    instead of 0.50 s.
  - **Cancel:** aborting a request frees the engine at once; the next request started in 0.09 s.
  - **Mock engine:** works when started with flags, because basalt's config files always need a model.

### M1: Core loop (in-memory transport, mock engine)
- The protocol package, the agent with SQLite and runs, and a minimal chat page.
- **Done when:**
  - a client that disconnects mid-reply and resumes gets every token exactly once, even when the transport drops,
    duplicates and reorders messages;
  - two clients watching one run end up with the same text.

### M2: Remote
- The Supabase transport, encryption, counters, chunking, presence and the heartbeat.
- `outcrop enrol` with its QR code, rotation on first use, `outcrop devices revoke`, and `outcrop remote on|off`.
- Mobile-friendly layout: a conversation drawer, safe areas, the composer staying above the keyboard
  (`visualViewport`), and resuming when the page becomes visible again.
- **Done when:**
  - you enrol the phone by scanning the QR and chat on mobile data;
  - you lock the phone mid-reply, unlock it, and the whole reply is there;
  - a revoked device can't connect;
  - Supabase's Realtime inspector shows only ciphertext.

### M3: Good enough to use every day
- Conversation list, search, rename, pin and archive. An automatic title after the first reply (a small extra
  request with `reasoning_effort: none`).
- Markdown with code highlighting, and a collapsible thinking panel. Stop, Answer now, Regenerate, Edit and resend.
- Presets (system prompt plus sampling), basalt's status in the header (loading %, ready, queued, offline), and a
  context budget that warns before `max-context`.

### M4: Running it day to day
- The agent runs as a Windows task at logon. It starts basalt when a message arrives and stops it after N idle
  minutes to free the GPU (Linux's `--idle-sleep` isn't available on Windows). Nightly backup, and export to Markdown.

### Later
- **Attachments:** encrypted uploads to Supabase Storage, since messages can't carry files at 256 KB.
- Model controls, a Face ID app lock, Web Push, tools and MCP, and voice input.
- Local mode: let other devices on the home network in (it would need TLS and a pairing step), and switch the desktop
  between local and remote on its own.

---

## 8. Risks and gotchas

- **Safari can clear a site's stored data** (where the device key and session live) after 7 days of Safari use
  without visiting the site. Sites added to the home screen keep their data. On an iPhone, "Add to Home Screen" once
  (it's still just a web page); otherwise you may need to scan a fresh QR now and then.
- **Free-tier ceilings:** the 2 million monthly messages are a hard cap, and the project pauses if the PC is off for
  over a week. If either becomes a problem, Supabase Pro is $25 a month, and at that point a $5 VPS relay is cheaper.
- **Broadcast can drop messages,** so the protocol assumes it will. M1 tests that on purpose.
- **Two vendors:** if Vercel or Supabase is down, remote use is down. Nothing is lost, because history lives on the PC.
- **Basalt cancels on disconnect:** the agent must never tie a run's lifetime to a client.
- **GPU contention:** one 16 GB card, so basalt queues concurrent requests. Show "queued", and never let a title
  request get ahead of a chat turn.
- **Cold load:** the model file is 34 GB. Show `/health` load progress rather than a spinner.

---

## 9. Open questions

1. Which subdomain (`chat.`?), and who hosts the domain's DNS?
2. Is it OK to keep the repo private on GitHub, so Vercel deploys on every push?
3. iPhone or Android? It decides whether the "Add to Home Screen" step in §8 matters.
