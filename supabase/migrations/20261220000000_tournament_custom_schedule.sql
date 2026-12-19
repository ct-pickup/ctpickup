-- Custom group schedule and a per-tournament table tiebreaker, additively. Safe to run twice. NOT applied by this change; it is a file only.
--
-- COLUMNS ADDED (both nullable, both empty for existing rows, so nothing changes until an admin sets a value):
--   tournaments.tiebreak_rule        text     how group tables break ties: 'standard' or 'frost_cup'. Empty = 'standard' (today's rules).
--   tournament_matches.field_number  integer  the field a group match is played on (set by "Import group schedule"). Empty = not recorded.
-- No check rule is added: the app only ever writes 'standard' or 'frost_cup' and reads anything else as 'standard'.
-- No value is added to any constrained column (tournament_captains.status or payment_method, tournament_payments.status or method,
-- chat_rooms.room_type, tournaments.service_region are untouched).
--
-- The app works with or without this migration. With the columns missing: every tournament reads as the standard tiebreaker, saving the
-- Frost Cup tiebreaker is refused with a plain message that names this file, and an imported match is saved without its field (the time
-- and the slot are still saved, they use scheduled_at and round_number from earlier migrations).
--
-- READ ONLY CHECKS (safe on production), BEFORE:
--   -- 1. the new columns should not exist yet (0 rows):
--   select table_name, column_name from information_schema.columns
--    where table_schema = 'public' and (table_name, column_name) in (('tournaments','tiebreak_rule'),('tournament_matches','field_number'));
--   -- 2. the two columns this relies on from earlier migrations should exist (2 rows):
--   select table_name, column_name from information_schema.columns
--    where table_schema = 'public' and (table_name, column_name) in (('tournament_matches','round_number'),('tournament_group_members','tiebreak_draw'));
-- AFTER:
--   -- 2 rows from query 1, and every existing tournament still empty:
--   select count(*) filter (where tiebreak_rule is not null) as tournaments_with_a_rule from public.tournaments;
--
-- ROLLBACK (manual). Drops both columns. Any tiebreaker choice and any field number saved since is lost (tournaments then use the standard
-- tiebreaker again). Run the block between the markers after removing the leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- begin
--   if to_regclass('public.tournaments') is not null then
--     alter table public.tournaments drop column if exists tiebreak_rule;
--   end if;
--   if to_regclass('public.tournament_matches') is not null then
--     alter table public.tournament_matches drop column if exists field_number;
--   end if;
-- end
-- $rb$;
-- notify pgrst, 'reload schema';
-- commit;
-- <<< ROLLBACK END

begin;

do $m$
begin
  if to_regclass('public.tournaments') is not null then
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournaments' and column_name = 'tiebreak_rule') then
      alter table public.tournaments add column tiebreak_rule text;
    end if;
  end if;

  if to_regclass('public.tournament_matches') is not null then
    if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournament_matches' and column_name = 'field_number') then
      alter table public.tournament_matches add column field_number integer;
    end if;
  end if;
end
$m$;

notify pgrst, 'reload schema';

commit;
