-- Push notifications (the app from 1.6): the address of each phone the app is on, for pushes the stores deliver (Apple's
-- APNs, Google's FCM). The app sends it (play function, push_token) once the player has said yes to reminders and the
-- phone allows notifications; turning the reminders off in Settings marks it off. The push function sends through the
-- stores and marks the addresses they say are gone. Written and read by the functions only (service role).
create table if not exists public.push_tokens (
  token text primary key,
  user_id uuid not null references public.profiles(id) on delete cascade,
  platform text not null check (platform in ('ios', 'android')),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  sent_at timestamptz,
  gone_at timestamptz
);
create index if not exists push_tokens_user on public.push_tokens (user_id);
alter table public.push_tokens enable row level security;
revoke all on public.push_tokens from anon, authenticated;
grant all on public.push_tokens to service_role;

-- what went out: one row a send (the owner's message, its numbers)
create table if not exists public.push_runs (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  target text not null,
  message jsonb not null,
  sent integer not null default 0,
  gone integer not null default 0,
  failed integer not null default 0,
  errors jsonb not null default '[]'::jsonb
);
alter table public.push_runs enable row level security;
revoke all on public.push_runs from anon, authenticated;
grant all on public.push_runs to service_role;
