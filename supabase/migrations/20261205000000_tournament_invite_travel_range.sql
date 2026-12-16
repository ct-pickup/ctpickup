-- tournaments: an admin-set travel range for roster invites and join requests, additively.
-- Safe to run twice. NOT applied by this change; it is a file only.
--
-- ONE column on public.tournaments:
--   invite_max_drive_minutes integer null
--     null        = the default, 90 minutes (what the app uses when the column does not exist)
--     0           = no limit: anyone can be invited and anyone can ask to join
--     15 .. 300   = that many minutes of driving from the venue
-- A check keeps the value to those choices. Existing rows stay null, so nothing changes until an admin sets a value.
--
-- The app works with or without this migration: with the column missing every tournament reads as "90 minutes", and
-- changing the range from the admin screen answers "needs the database update" instead of failing quietly.
--
-- READ ONLY CHECKS (safe on production):
--   -- before: the column should not exist yet (0 rows)
--   select column_name from information_schema.columns
--    where table_schema = 'public' and table_name = 'tournaments' and column_name = 'invite_max_drive_minutes';
--   -- after: one row, and every existing tournament still null
--   select invite_max_drive_minutes, count(*) from public.tournaments group by 1;
--
-- ROLLBACK (manual). Drops the setting. Tournaments go back to the 90 minute default. Run the block between the markers after
-- removing the leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- begin
--   if to_regclass('public.tournaments') is not null then
--     alter table public.tournaments drop constraint if exists tournaments_invite_max_drive_minutes_check;
--     alter table public.tournaments drop column if exists invite_max_drive_minutes;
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
    if not exists (
      select 1 from information_schema.columns
       where table_schema = 'public' and table_name = 'tournaments' and column_name = 'invite_max_drive_minutes'
    ) then
      alter table public.tournaments add column invite_max_drive_minutes integer;
    end if;

    if not exists (
      select 1 from pg_constraint
       where conrelid = 'public.tournaments'::regclass and conname = 'tournaments_invite_max_drive_minutes_check'
    ) then
      alter table public.tournaments
        add constraint tournaments_invite_max_drive_minutes_check
        check (invite_max_drive_minutes is null or invite_max_drive_minutes = 0 or invite_max_drive_minutes between 15 and 300);
    end if;
  end if;
end
$m$;

notify pgrst, 'reload schema';

commit;
