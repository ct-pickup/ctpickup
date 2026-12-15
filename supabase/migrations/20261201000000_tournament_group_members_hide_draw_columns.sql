-- Tournament draw columns: stop signed in players from reading seed, pot and draw_avg straight from the database.
-- NOT APPLIED. A file only, written because the server side fixes cannot close this hole.
--
-- WHY: tournament_group_members has a select policy for every authenticated user (20260511143000, "using (true)"), and migration
-- 20261109000000 added seed, pot and draw_avg to that table. The app and the API never show the pot, but any signed in client can run
-- `select * from tournament_group_members` and read it, and the draw average, whatever the API hides before the draw.
--
-- WHAT IT DOES: takes back table wide select from the authenticated role and grants select on every column EXCEPT seed, pot and draw_avg.
-- The server (service role) is not affected: the bracket route, the admin screens and Generate Groups keep working. The released app
-- never selects these columns; it only listens for changes on the table (a refresh signal).
--
-- READ BEFORE APPLYING: Supabase Realtime sends row data to subscribers it is allowed to read. With column level privileges a realtime
-- subscription to this table can stop delivering (or fail to subscribe) for the authenticated role. The released app uses exactly such a
-- subscription (mobile/app/tournament-bracket-view.tsx) as a "something changed, reload" signal, and also reloads on a timer, so the worst
-- case is a slower live refresh. Try it on the dev project first and watch the bracket screen update.
--
-- Rollback (manual):
--   begin;
--   do $rb$ begin
--     if to_regclass('public.tournament_group_members') is not null then
--       grant select on table public.tournament_group_members to authenticated;
--     end if;
--   end $rb$;
--   commit;
--
-- Verify after running (as an ordinary signed in user, not the service role):
--   select seed from public.tournament_group_members limit 1;    -- permission denied
--   select id, team_id, points from public.tournament_group_members limit 1;   -- works

begin;

do $hide$
declare
  cols text;
begin
  if to_regclass('public.tournament_group_members') is null then
    return;
  end if;
  select string_agg(quote_ident(column_name), ', ' order by ordinal_position) into cols
    from information_schema.columns
   where table_schema = 'public' and table_name = 'tournament_group_members'
     and column_name not in ('seed', 'pot', 'draw_avg');
  if cols is null then
    return;
  end if;
  execute 'revoke select on table public.tournament_group_members from authenticated';
  execute format('grant select (%s) on table public.tournament_group_members to authenticated', cols);
end
$hide$;

commit;
