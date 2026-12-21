-- Team score reports for Frost Cup group matches, additively. Safe to run twice. NOT applied by this change; it is a file only.
--
-- TABLES ADDED (nothing existing is altered, no value is added to any constrained column; tournament_captains.status or payment_method,
-- tournament_payments.status or method, chat_rooms.room_type, tournaments.service_region are untouched):
--
--   public.tournament_report_links   one row per team: the private link for /report/<token>.
--     captain_id     uuid primary key  the team (tournament_captains.id); deleting the team deletes its link
--     tournament_id  uuid not null     the tournament (deleting it deletes the link)
--     token_hash     text not null unique  SHA-256 of the token. The token itself is never stored; the server rebuilds it from a secret
--                                          plus captain_id and token_version, so the organizer can show the link again.
--     token_version  integer not null default 1  "Make a new link" adds 1, which kills the old link
--     created_at, rotated_at  timestamptz
--
--   public.tournament_match_reports  one row per team per match: what that team reported.
--     id             uuid primary key
--     tournament_id  uuid not null
--     match_id       uuid not null  (tournament_matches.id; deleting the match deletes its reports)
--     captain_id     uuid not null  the team that reported (tournament_captains.id)
--     score_a, score_b  integer not null (0 to 99)  the score in the match's own order (team A, team B)
--     goals          jsonb not null default '[]'  this team's own scorers: [{ "key", "name", "other" }]. "other" = own goal or not a listed player.
--     client_seq     bigint not null default 0  the phone's edit counter, so a late retry never overwrites a newer edit
--     claimed_at     timestamptz  set by the one request that turns two agreeing reports into the official result (stops a double save)
--     created_at, updated_at  timestamptz
--     unique (match_id, captain_id): one report per team per match, which is what makes a double tap or a retry safe.
--
-- Both tables have row level security on with NO policy and no grant to the app's public roles: only the server (service role) reads or
-- writes them. A player's phone never talks to these tables directly.
--
-- The app works with or without this migration. Without it the report page says reporting is not set up yet and the organizer's panel says
-- the database update has not been applied; no score is touched.
--
-- READ ONLY CHECKS (safe on production), BEFORE:
--   -- 1. the two tables should not exist yet (0 rows):
--   select table_name from information_schema.tables
--    where table_schema = 'public' and table_name in ('tournament_report_links','tournament_match_reports');
--   -- 2. the tables this relies on should exist (3 rows):
--   select table_name from information_schema.tables
--    where table_schema = 'public' and table_name in ('tournaments','tournament_captains','tournament_matches');
-- AFTER:
--   -- 2 rows from query 1, both empty:
--   select (select count(*) from public.tournament_report_links) as links, (select count(*) from public.tournament_match_reports) as reports;
--
-- ROLLBACK (manual). Drops both tables. Every link is lost (captains' saved links stop working) and every pending report is lost; official
-- scores already saved from reports stay, they live in tournament_matches. Run the block between the markers after removing the leading "-- ".
-- >>> ROLLBACK BEGIN
-- begin;
-- drop table if exists public.tournament_match_reports;
-- drop table if exists public.tournament_report_links;
-- notify pgrst, 'reload schema';
-- commit;
-- <<< ROLLBACK END

begin;

do $m$
begin
  if to_regclass('public.tournaments') is not null and to_regclass('public.tournament_captains') is not null then
    create table if not exists public.tournament_report_links (
      captain_id    uuid primary key references public.tournament_captains(id) on delete cascade,
      tournament_id uuid not null references public.tournaments(id) on delete cascade,
      token_hash    text not null,
      token_version integer not null default 1,
      created_at    timestamptz not null default now(),
      rotated_at    timestamptz
    );
    create unique index if not exists tournament_report_links_token_hash_key on public.tournament_report_links (token_hash);
    create index if not exists tournament_report_links_tournament_idx on public.tournament_report_links (tournament_id);
    alter table public.tournament_report_links enable row level security;
  end if;

  if to_regclass('public.tournaments') is not null and to_regclass('public.tournament_captains') is not null and to_regclass('public.tournament_matches') is not null then
    create table if not exists public.tournament_match_reports (
      id            uuid primary key default gen_random_uuid(),
      tournament_id uuid not null references public.tournaments(id) on delete cascade,
      match_id      uuid not null references public.tournament_matches(id) on delete cascade,
      captain_id    uuid not null references public.tournament_captains(id) on delete cascade,
      score_a       integer not null check (score_a between 0 and 99),
      score_b       integer not null check (score_b between 0 and 99),
      goals         jsonb not null default '[]'::jsonb,
      client_seq    bigint not null default 0,
      claimed_at    timestamptz,
      created_at    timestamptz not null default now(),
      updated_at    timestamptz not null default now(),
      constraint tournament_match_reports_one_per_team unique (match_id, captain_id)
    );
    create index if not exists tournament_match_reports_tournament_idx on public.tournament_match_reports (tournament_id, match_id);
    alter table public.tournament_match_reports enable row level security;
  end if;

  -- Server only: take every default grant away from the public roles (they do not exist in every database, so each is checked first).
  if to_regclass('public.tournament_report_links') is not null then
    if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on public.tournament_report_links from anon; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on public.tournament_report_links from authenticated; end if;
  end if;
  if to_regclass('public.tournament_match_reports') is not null then
    if exists (select 1 from pg_roles where rolname = 'anon') then revoke all on public.tournament_match_reports from anon; end if;
    if exists (select 1 from pg_roles where rolname = 'authenticated') then revoke all on public.tournament_match_reports from authenticated; end if;
  end if;
end
$m$;

notify pgrst, 'reload schema';

commit;
