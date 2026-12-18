-- Outcrop: one-time Supabase setup. Run it once in the dashboard: SQL Editor → New query → paste → Run.
-- It is safe to run again.
--
-- Also turn these off in the dashboard (setup.sql can't):
--   Authentication → Sign In / Providers → "Allow new users to sign up"
--   Realtime → Settings → "Allow public access"   (so every channel is private and goes through the rules below)

-- Who may use which channel.
--   A device may only use its own channel, "outcrop:<its Supabase user id>".
--   The PC's user, marked by app_metadata.outcrop_role = 'pc', may use every outcrop channel. Only the secret key can
--   set app_metadata, and `pnpm agent setup` sets it on the PC's user.
-- SELECT covers joining and receiving; INSERT covers sending. Both cover broadcast and presence.
drop policy if exists "outcrop: receive" on realtime.messages;
create policy "outcrop: receive" on realtime.messages
  for select to authenticated
  using (
    realtime.messages.extension in ('broadcast', 'presence')
    and (
      realtime.topic() = 'outcrop:' || (select auth.uid())::text
      or ((select auth.jwt()) -> 'app_metadata' ->> 'outcrop_role' = 'pc' and realtime.topic() like 'outcrop:%')
    )
  );

drop policy if exists "outcrop: send" on realtime.messages;
create policy "outcrop: send" on realtime.messages
  for insert to authenticated
  with check (
    realtime.messages.extension in ('broadcast', 'presence')
    and (
      realtime.topic() = 'outcrop:' || (select auth.uid())::text
      or ((select auth.jwt()) -> 'app_metadata' ->> 'outcrop_role' = 'pc' and realtime.topic() like 'outcrop:%')
    )
  );

-- The PC writes here daily, because a free project with no database activity for 7 days is paused.
-- RLS is on with no policies, so only the secret key (on the PC) can touch it.
create table if not exists public.outcrop_heartbeat (
  id int primary key default 1 check (id = 1),
  at timestamptz not null default now()
);
alter table public.outcrop_heartbeat enable row level security;
