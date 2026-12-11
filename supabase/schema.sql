-- ============================================================================
-- KEYFLOW TYPING APP — Supabase Database Schema, RLS Policies & Leaderboard RPC
-- Run this entire script in: Supabase Dashboard -> SQL Editor -> New Query
-- Safe to re-run (idempotent). Does NOT expose emails or secret keys.
-- ============================================================================

-- 1. PROFILES TABLE (stores public usernames linked to auth.users)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  username text not null,
  created_at timestamptz not null default now()
);

alter table public.profiles
  add column if not exists created_at timestamptz not null default now();

-- Ensure case-insensitive unique usernames
create unique index if not exists profiles_username_lower_unique
  on public.profiles (lower(username));

-- Enforce clean username format (3-24 chars: letters, numbers, _, -)
do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'profiles_username_format_check'
  ) then
    alter table public.profiles
      add constraint profiles_username_format_check
      check (username ~ '^[a-zA-Z0-9_-]{3,24}$');
  end if;
end $$;


-- 2. TYPING_TESTS TABLE (stores every completed test for authenticated users)
create table if not exists public.typing_tests (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  wpm integer not null check (wpm >= 0 and wpm <= 400),
  accuracy numeric(5,2) not null check (accuracy >= 0 and accuracy <= 100),
  mode integer not null default 30 check (mode in (15, 30, 60)),
  created_at timestamptz not null default now()
);

-- Ensure optional columns exist if table was created earlier without them
alter table public.typing_tests
  add column if not exists mode integer not null default 30;

alter table public.typing_tests
  add column if not exists created_at timestamptz not null default now();

-- Performance indexes for My History and Leaderboard queries
create index if not exists typing_tests_user_created_idx
  on public.typing_tests (user_id, created_at desc);

create index if not exists typing_tests_user_wpm_idx
  on public.typing_tests (user_id, wpm desc);


-- 3. AUTO-CREATE PROFILE TRIGGER ON SIGN UP
-- Runs with SECURITY DEFINER so profile creation succeeds even if email confirmation is enabled.
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_username text;
  clean_username text;
  final_username text;
begin
  raw_username := coalesce(
    new.raw_user_meta_data ->> 'username',
    split_part(coalesce(new.email, 'typist'), '@', 1)
  );

  -- Keep only allowed characters and trim to max 24 chars
  clean_username := regexp_replace(trim(raw_username), '[^a-zA-Z0-9_-]', '', 'g');
  if length(clean_username) < 3 then
    clean_username := 'typist_' || substr(replace(new.id::text, '-', ''), 1, 6);
  end if;
  clean_username := left(clean_username, 24);

  final_username := clean_username;

  -- Resolve rare username collision with a short deterministic suffix
  if exists (
    select 1 from public.profiles p
    where lower(p.username) = lower(final_username)
      and p.id <> new.id
  ) then
    final_username := left(clean_username, 19) || '_' || substr(replace(new.id::text, '-', ''), 1, 4);
  end if;

  insert into public.profiles (id, username)
  values (new.id, final_username)
  on conflict (id) do update
    set username = excluded.username;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();


-- 4. ROW-LEVEL SECURITY (RLS) & PRIVILEGES
alter table public.profiles enable row level security;
alter table public.typing_tests enable row level security;

-- Lock down direct table access from anonymous visitors
revoke all on public.profiles from anon;
revoke all on public.typing_tests from anon;

-- Grant table privileges to authenticated users (enforced by RLS below)
grant select, insert, update on public.profiles to authenticated;
grant select, insert, update, delete on public.typing_tests to authenticated;

-- Profiles RLS: users can only view/insert/update their own profile
drop policy if exists "Users can view own profile" on public.profiles;
create policy "Users can view own profile"
  on public.profiles
  for select
  to authenticated
  using (auth.uid() = id);

drop policy if exists "Users can insert own profile" on public.profiles;
create policy "Users can insert own profile"
  on public.profiles
  for insert
  to authenticated
  with check (auth.uid() = id);

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles
  for update
  to authenticated
  using (auth.uid() = id)
  with check (auth.uid() = id);

-- Typing Tests RLS: users can ONLY read, insert, update, and delete their own scores
drop policy if exists "Users can view own typing tests" on public.typing_tests;
create policy "Users can view own typing tests"
  on public.typing_tests
  for select
  to authenticated
  using (auth.uid() = user_id);

drop policy if exists "Users can insert own typing tests" on public.typing_tests;
create policy "Users can insert own typing tests"
  on public.typing_tests
  for insert
  to authenticated
  with check (auth.uid() = user_id);

drop policy if exists "Users can update own typing tests" on public.typing_tests;
create policy "Users can update own typing tests"
  on public.typing_tests
  for update
  to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id);

drop policy if exists "Users can delete own typing tests" on public.typing_tests;
create policy "Users can delete own typing tests"
  on public.typing_tests
  for delete
  to authenticated
  using (auth.uid() = user_id);


-- 5. USERNAME AVAILABILITY CHECK RPC (safe for Sign Up form; does not expose profiles)
create or replace function public.is_username_available(candidate text)
returns boolean
language sql
security definer
set search_path = public
as $$
  select not exists (
    select 1
    from public.profiles
    where lower(username) = lower(trim(candidate))
  );
$$;

revoke all on function public.is_username_available(text) from public;
grant execute on function public.is_username_available(text) to anon, authenticated;


-- 6. PUBLIC LEADERBOARD RPC
-- Returns Top 10 users ranked by their best WPM, exposing USERNAMES ONLY (never emails or user IDs).
drop function if exists public.get_leaderboard();
create or replace function public.get_leaderboard()
returns table (
  username text,
  best_wpm integer,
  best_accuracy numeric,
  tests_count bigint
)
language sql
security definer
set search_path = public
as $$
  with ranked_user_tests as (
    select
      t.user_id,
      t.wpm,
      t.accuracy,
      t.created_at,
      row_number() over (
        partition by t.user_id
        order by t.wpm desc, t.accuracy desc, t.created_at asc
      ) as rn,
      count(*) over (partition by t.user_id) as tests_count
    from public.typing_tests t
  )
  select
    p.username,
    r.wpm::integer as best_wpm,
    round(r.accuracy::numeric, 1) as best_accuracy,
    r.tests_count
  from ranked_user_tests r
  inner join public.profiles p on p.id = r.user_id
  where r.rn = 1
  order by r.wpm desc, r.accuracy desc, r.created_at asc
  limit 10;
$$;

revoke all on function public.get_leaderboard() from public;
grant execute on function public.get_leaderboard() to anon, authenticated;


-- 7. BACKFILL PROFILES FOR ANY EXISTING AUTH USERS WITHOUT A PROFILE ROW
insert into public.profiles (id, username)
select
  u.id,
  left(
    case
      when length(regexp_replace(coalesce(u.raw_user_meta_data ->> 'username', split_part(coalesce(u.email, 'typist'), '@', 1)), '[^a-zA-Z0-9_-]', '', 'g')) >= 3
      then regexp_replace(coalesce(u.raw_user_meta_data ->> 'username', split_part(coalesce(u.email, 'typist'), '@', 1)), '[^a-zA-Z0-9_-]', '', 'g')
      else 'typist_' || substr(replace(u.id::text, '-', ''), 1, 6)
    end,
    24
  )
from auth.users u
where not exists (select 1 from public.profiles p where p.id = u.id)
on conflict do nothing;
