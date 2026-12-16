-- tournament_join_requests: give the production table the column the app asks for, additively.
-- Safe to run twice. NOT applied by this change; it is a file only.
--
-- WHY: the repo migration 20260511143000 says "create table if not exists", so it never reshaped the table production already had. Production's
-- table has user_id (and no requester_user_id). The server code asks for requester_user_id, so "Request to join a team" answers:
--   Could not find the 'requester_user_id' column of 'tournament_join_requests' in the schema cache
--
-- WHAT IT DOES (nothing is dropped or renamed):
--   1. adds requester_user_id uuid (nullable) when it is missing, and user_id uuid (nullable) when THAT is missing (a database built from the
--      repo migration has requester_user_id and no user_id), so both columns exist everywhere;
--   2. fills whichever one is empty from the other, for every existing row;
--   3. keeps the two equal from now on with a small trigger, so anything that still reads user_id sees the same person;
--   4. asks PostgREST to reload its schema cache.
-- The server code works with or without this migration (it asks the database which column exists), so it can be deployed first.
--
-- READ ONLY CHECKS (safe on production):
--   -- before: the columns today. Expect user_id and NO requester_user_id.
--   select column_name, data_type, is_nullable from information_schema.columns
--    where table_schema = 'public' and table_name = 'tournament_join_requests' order by ordinal_position;
--   -- before: how many rows have a person (user_id) and would be copied
--   select count(*) as rows_total, count(user_id) as with_user_id from public.tournament_join_requests;
--   -- after: both columns, same person on every row. Expect mismatched = 0 and missing_requester = 0.
--   select count(*) filter (where requester_user_id is distinct from user_id) as mismatched,
--          count(*) filter (where requester_user_id is null) as missing_requester
--     from public.tournament_join_requests;
--
-- ROLLBACK (manual). Removes only the trigger and its function. The columns are left in place on purpose (they are additive and harmless, and
-- on a database built from the repo migration requester_user_id is the original column). Run the block between the markers after removing the
-- leading "-- " from each line.
-- >>> ROLLBACK BEGIN
-- begin;
-- do $rb$
-- begin
--   if to_regclass('public.tournament_join_requests') is not null then
--     drop trigger if exists tournament_join_requests_sync_person on public.tournament_join_requests;
--   end if;
--   drop function if exists public.tournament_join_requests_sync_person();
-- end
-- $rb$;
-- commit;
-- <<< ROLLBACK END

begin;

do $m$
begin
  if to_regclass('public.tournament_join_requests') is null then
    return;
  end if;

  execute $f$
    create or replace function public.tournament_join_requests_sync_person()
    returns trigger
    language plpgsql
    as $b$
    begin
      -- whichever of the two was given fills the other; if both are given, requester_user_id wins
      if new.requester_user_id is null then
        new.requester_user_id := new.user_id;
      elsif new.user_id is distinct from new.requester_user_id then
        new.user_id := new.requester_user_id;
      end if;
      return new;
    end
    $b$
  $f$;

  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournament_join_requests' and column_name = 'requester_user_id') then
    alter table public.tournament_join_requests add column requester_user_id uuid;
  end if;
  if not exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'tournament_join_requests' and column_name = 'user_id') then
    alter table public.tournament_join_requests add column user_id uuid;
  end if;

  -- the trigger must not fire while we fill the columns in (it would rewrite rows twice); fill first, then add the trigger
  drop trigger if exists tournament_join_requests_sync_person on public.tournament_join_requests;
  update public.tournament_join_requests set requester_user_id = user_id where requester_user_id is null and user_id is not null;
  update public.tournament_join_requests set user_id = requester_user_id where user_id is null and requester_user_id is not null;

  create trigger tournament_join_requests_sync_person
    before insert or update on public.tournament_join_requests
    for each row execute function public.tournament_join_requests_sync_person();

  create index if not exists tournament_join_requests_requester_idx on public.tournament_join_requests (requester_user_id);
end
$m$;

notify pgrst, 'reload schema';

commit;
