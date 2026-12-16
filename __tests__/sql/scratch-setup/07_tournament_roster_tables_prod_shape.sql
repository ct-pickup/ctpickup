-- The three roster tables exactly as production has them, read from the live database (columns, types, nullability and defaults).
-- No foreign keys, check or unique constraints are invented here: none were read from production, so none are assumed.
-- NOTE the join request table has user_id (not requester_user_id): the repo migration 20260511143000 never reshaped the production table.
drop table if exists public.tournament_join_requests cascade;
drop table if exists public.tournament_roster_prelim cascade;
drop table if exists public.tournament_roster cascade;

create table public.tournament_join_requests (
  captain_id uuid,
  created_at timestamptz default now(),
  id uuid primary key default gen_random_uuid(),
  message text,
  responded_at timestamptz,
  status text default 'pending',
  tournament_id uuid,
  user_id uuid
);

create table public.tournament_roster (
  captain_id uuid,
  created_at timestamptz default now(),
  id uuid primary key default gen_random_uuid(),
  invited_at timestamptz default now(),
  invited_by uuid,
  responded_at timestamptz,
  status text default 'invited',
  tournament_id uuid,
  user_id uuid
);

create table public.tournament_roster_prelim (
  captain_id uuid not null,
  created_at timestamptz not null default now(),
  full_name text not null,
  id uuid primary key default gen_random_uuid(),
  instagram text not null,
  tournament_id uuid not null
);
