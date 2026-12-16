-- Dress rehearsal schema: everything the tournament routes read or write, shaped like production, on top of what setup.sh builds.
-- Run by __tests__/sql/scratch-setup/rehearsal.sh into a SEPARATE database ("rehearsal"). Never run it against a real database.
-- Column types are the closest the repo shows; the two constraints below are production's exact rules (read from the live database).

alter table public.tournaments
  add column if not exists canceled_at timestamptz, add column if not exists created_at timestamptz default now(),
  add column if not exists early_termination boolean default false, add column if not exists entry_fee_cents int default 0,
  add column if not exists max_teams int, add column if not exists min_roster_players int,
  add column if not exists official_threshold int, add column if not exists target_teams int,
  add column if not exists prizes_paid_at timestamptz, add column if not exists prizes_paid_by uuid,
  add column if not exists registration_deadline timestamptz, add column if not exists staff_announcement text,
  add column if not exists staff_announcement_at timestamptz, add column if not exists start_reminder_sent_at timestamptz,
  add column if not exists updated_at timestamptz default now(), add column if not exists format_summary text,
  add column if not exists payment_mode text not null default 'stripe', add column if not exists payment_instructions text;
alter table public.tournaments add column if not exists rated boolean not null default false;
alter table public.tournaments add column if not exists count_for_season boolean not null default false;

alter table public.tournament_captains
  add column if not exists captain_instagram text, add column if not exists captain_verified boolean default false,
  add column if not exists claim_submitted_at timestamptz, add column if not exists expected_players int,
  add column if not exists ip text, add column if not exists user_agent text, add column if not exists payment_due_at timestamptz,
  add column if not exists payment_method text, add column if not exists payment_received_at timestamptz,
  add column if not exists payment_requested_at timestamptz, add column if not exists players_paid int default 0,
  add column if not exists created_at timestamptz default now();
alter table public.tournament_captains alter column status set default 'claim_submitted';

-- PRODUCTION'S TWO RULES, exactly as read from the live database (before the pending fix migrations).
alter table public.tournament_captains drop constraint if exists tournament_captains_payment_method_check;
alter table public.tournament_captains add constraint tournament_captains_payment_method_check
  check (payment_method = any (array['stripe','zelle','paypal']));
alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains add constraint tournament_captains_status_check
  check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));

create table if not exists public.tournament_groups (id uuid primary key default gen_random_uuid(), tournament_id uuid references public.tournaments(id) on delete cascade, group_name text);
alter table public.tournament_matches add column if not exists group_name text, add column if not exists group_id uuid;
alter table public.tournament_group_members add column if not exists group_id uuid;

create table if not exists public.tournament_payments (id uuid primary key default gen_random_uuid(), tournament_id uuid, captain_id uuid, amount_cents int, players_count int, method text, status text,
  stripe_session_id text, stripe_payment_intent_id text, refund_id text, created_at timestamptz default now());
create table if not exists public.tournament_match_goals (id uuid primary key default gen_random_uuid(), tournament_id uuid, match_id uuid references public.tournament_matches(id) on delete cascade,
  team_id uuid, scorer_name text, minute int, is_own_goal boolean default false, created_at timestamptz default now());
create table if not exists public.tournament_mvp_votes (id uuid primary key default gen_random_uuid(), match_id uuid references public.tournament_matches(id) on delete cascade,
  voter_user_id uuid, voted_for_name text, created_at timestamptz default now(), unique (match_id, voter_user_id));
create table if not exists public.tournament_consents (id uuid primary key default gen_random_uuid(), user_id uuid, agreed boolean, agreement_text text, agreement_title text, auth_email text,
  consent_version text, full_name text, ip_address text, page text, signed_name text, user_agent text, created_at timestamptz default now());
create table if not exists public.tourney_submissions (id uuid primary key default gen_random_uuid(), age int, availability text, created_at timestamptz default now(), decision text, first_name text,
  instagram text, instagram_norm text, last_name text, level text, meta jsonb, notes text, phone text, reviewed boolean default false);

create table if not exists public.chat_rooms (id uuid primary key default gen_random_uuid(), announcements_only boolean default false, is_active boolean default true, room_type text, slug text unique, title text, tournament_id uuid);
create table if not exists public.chat_room_members (id uuid primary key default gen_random_uuid(), room_id uuid references public.chat_rooms(id) on delete cascade, user_id uuid, unique (room_id, user_id));

-- the profile columns the tournament routes read
alter table public.profiles add column if not exists username text, add column if not exists first_name text, add column if not exists last_name text,
  add column if not exists full_name text, add column if not exists instagram text, add column if not exists avatar_url text, add column if not exists zip text,
  add column if not exists region text, add column if not exists email text, add column if not exists display_name text;

-- the mirror of player_ratings.verification that the admin tier route and the profile chip use (production has it, with the same enum)
alter table public.profiles add column if not exists verification_level public.verification_level not null default 'self';

-- push: devices and the player notification switches
create table if not exists public.user_push_devices (id uuid primary key default gen_random_uuid(), user_id uuid, expo_push_token text unique, installation_context text,
  push_notifications_enabled boolean default true, marketing_push_enabled boolean default false, created_at timestamptz default now());
alter table public.profiles add column if not exists push_cat_games boolean, add column if not exists push_cat_reminders boolean, add column if not exists push_cat_results boolean,
  add column if not exists push_cat_chat boolean, add column if not exists push_cat_fields boolean, add column if not exists marketing_push_enabled boolean,
  add column if not exists quiet_hours_enabled boolean, add column if not exists quiet_hours_start int, add column if not exists quiet_hours_end int, add column if not exists quiet_hours_tz text,
  add column if not exists analytics_opt_out boolean;

-- profile columns the roster and claim routes read, the waiver table the claim route checks, and the unique rule the claim upsert relies on
alter table public.profiles add column if not exists zip_code text, add column if not exists nearest_venue text, add column if not exists max_drive_minutes int,
  add column if not exists playing_position text;
create table if not exists public.user_waiver_acceptance (id uuid primary key default gen_random_uuid(), user_id uuid, version text, accepted_at timestamptz default now());
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'tournament_captains_tournament_id_user_id_key') then
    alter table public.tournament_captains add constraint tournament_captains_tournament_id_user_id_key unique (tournament_id, user_id);
  end if;
end $$;
