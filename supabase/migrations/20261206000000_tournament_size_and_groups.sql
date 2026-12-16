-- Tournament size (8 to 16 teams) and group setup, additively. Safe to run twice. NOT applied by this change; it is a file only.
--
-- COLUMNS ADDED (all nullable, all empty for existing rows, so nothing changes until an admin sets a value):
--   tournaments.group_layout        text      group sizes, for example '7,7'. Empty = the default for the number of teams.
--   tournaments.group_meetings      smallint  1 or 2: how many times each pair in a group plays. Empty = 1.
--   tournaments.group_fields        smallint  1 to 8: fields used at once per group. Empty = 2.
--   tournament_matches.round_number integer   the round a group match is played in (no team plays twice in a round).
--   tournament_group_members.tiebreak_draw double precision   the stored draw used as the last tiebreaker.
-- Check rules are only on values this change owns (group_layout format, group_meetings, group_fields).
--
-- ONE EXISTING RULE MAY BE REPLACED: tournaments.max_teams. The app used to accept 8 to 12. If production has a check rule on max_teams
-- (the read-only query below shows it), it would refuse 13 to 16, so any check on tournaments that mentions max_teams is replaced by
-- tournaments_max_teams_range_check (empty, or 8 to 16). It is added NOT VALID so an old row outside the range cannot make the migration fail.
-- No value is added to any other constrained column (tournament_captains.status or payment_method, tournament_payments.status or method,
-- chat_rooms.room_type, tournaments.service_region are untouched).
--
-- The app works with or without this migration: with the columns missing every tournament reads as default groups, played once, 2 fields per
-- group, and group matches are saved without a round number (their match_number still follows the playing order).
--
-- READ ONLY CHECKS (safe on production), BEFORE:
--   -- 1. any rule on max_teams (note the definition; this migration replaces it with 8 to 16):
--   select conname, pg_get_constraintdef(oid) from pg_constraint
--    where conrelid = 'public.tournaments'::regclass and contype = 'c' and pg_get_constraintdef(oid) ilike '%max_teams%';
--   -- 2. the new columns should not exist yet (0 rows):
--   select table_name, column_name from information_schema.columns
--    where table_schema = 'public' and (table_name, column_name) in
--      (('tournaments','group_layout'),('tournaments','group_meetings'),('tournaments','group_fields'),
--       ('tournament_matches','round_number'),('tournament_group_members','tiebreak_draw'));
--   -- 3. current max_teams values:
--   select max_teams, count(*) from public.tournaments group by 1 order by 1;
-- AFTER:
--   -- 5 rows from query 2, and every existing tournament still empty:
--   select count(*) filter (where group_layout is not null or group_meetings is not null or group_fields is not null) as tournaments_with_settings from public.tournaments;
--
-- ROLLBACK (manual). Drops the five columns and our rules. Any group layout, meetings, fields, round number and stored draw saved since is lost.
-- The max_teams range rule is left in place (it cannot restore a rule we did not write; it only allows 8 to 16). Run the block between the
-- markers after removing the leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- begin
--   if to_regclass('public.tournaments') is not null then
--     alter table public.tournaments drop constraint if exists tournaments_group_layout_check;
--     alter table public.tournaments drop constraint if exists tournaments_group_meetings_check;
--     alter table public.tournaments drop constraint if exists tournaments_group_fields_check;
--     alter table public.tournaments drop column if exists group_layout;
--     alter table public.tournaments drop column if exists group_meetings;
--     alter table public.tournaments drop column if exists group_fields;
--   end if;
--   if to_regclass('public.tournament_matches') is not null then
--     alter table public.tournament_matches drop column if exists round_number;
--   end if;
--   if to_regclass('public.tournament_group_members') is not null then
--     alter table public.tournament_group_members drop column if exists tiebreak_draw;
--   end if;
-- end
-- $rb$;
-- notify pgrst, 'reload schema';
-- commit;
-- <<< ROLLBACK END

begin;

do $m$
declare
  c record;
begin
  if to_regclass('public.tournaments') is not null then
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournaments' and column_name = 'group_layout') then
      alter table public.tournaments add column group_layout text;
    end if;
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournaments' and column_name = 'group_meetings') then
      alter table public.tournaments add column group_meetings smallint;
    end if;
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournaments' and column_name = 'group_fields') then
      alter table public.tournaments add column group_fields smallint;
    end if;

    if not exists (select 1 from pg_constraint where conrelid = 'public.tournaments'::regclass and conname = 'tournaments_group_layout_check') then
      alter table public.tournaments add constraint tournaments_group_layout_check
        check (group_layout is null or group_layout ~ '^[0-9]+(,[0-9]+)*$');
    end if;
    if not exists (select 1 from pg_constraint where conrelid = 'public.tournaments'::regclass and conname = 'tournaments_group_meetings_check') then
      alter table public.tournaments add constraint tournaments_group_meetings_check
        check (group_meetings is null or group_meetings in (1, 2));
    end if;
    if not exists (select 1 from pg_constraint where conrelid = 'public.tournaments'::regclass and conname = 'tournaments_group_fields_check') then
      alter table public.tournaments add constraint tournaments_group_fields_check
        check (group_fields is null or group_fields between 1 and 8);
    end if;

    -- A rule on max_teams that stops 13 to 16 teams is replaced by one that allows 8 to 16.
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournaments' and column_name = 'max_teams') then
      for c in
        select conname from pg_constraint
         where conrelid = 'public.tournaments'::regclass and contype = 'c'
           and pg_get_constraintdef(oid) ilike '%max_teams%'
           and conname <> 'tournaments_max_teams_range_check'
      loop
        execute format('alter table public.tournaments drop constraint %I', c.conname);
      end loop;
      if not exists (select 1 from pg_constraint where conrelid = 'public.tournaments'::regclass and conname = 'tournaments_max_teams_range_check') then
        alter table public.tournaments add constraint tournaments_max_teams_range_check
          check (max_teams is null or max_teams between 8 and 16) not valid;
      end if;
    end if;
  end if;

  if to_regclass('public.tournament_matches') is not null then
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournament_matches' and column_name = 'round_number') then
      alter table public.tournament_matches add column round_number integer;
    end if;
  end if;

  if to_regclass('public.tournament_group_members') is not null then
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournament_group_members' and column_name = 'tiebreak_draw') then
      alter table public.tournament_group_members add column tiebreak_draw double precision;
    end if;
  end if;
end
$m$;

notify pgrst, 'reload schema';

commit;
