-- Every value rule on the tournament tables, as production has them. READ ONLY. Paste the result back to compare it with
-- scripts/tournament-schema/tournament_value_table.md (the values the code writes).
-- Tables: tournaments, tournament_captains, tournament_roster, tournament_join_requests, tournament_roster_prelim, tournament_matches,
--         tournament_groups, tournament_group_members, tournament_match_runs, tournament_rating_days, tournament_match_rating,
--         tournament_payments, tournament_match_goals, tournament_mvp_votes, tournament_consents, tourney_submissions, chat_rooms.
-- One result, labeled rows (kind, tbl, name, definition), at most 99 rows. Kinds:
--   check    every check rule, in Postgres's own words (this is where the allowed values of status, stage, method and so on live)
--   enum     every column that uses an enum type, with the type name and ALL its labels in order
--   unique   every unique rule and every unique index (a primary key is shown too)
--   trigger  every trigger that is not one Postgres adds itself
select kind, tbl, name, definition
from (
  select 'check' as kind, cl.relname::text as tbl, k.conname::text as name, pg_get_constraintdef(k.oid) as definition
    from pg_constraint k join pg_class cl on cl.oid = k.conrelid join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and k.contype = 'c'
     and cl.relname in ('tournaments','tournament_captains','tournament_roster','tournament_join_requests','tournament_roster_prelim','tournament_matches','tournament_groups','tournament_group_members','tournament_match_runs','tournament_rating_days','tournament_match_rating','tournament_payments','tournament_match_goals','tournament_mvp_votes','tournament_consents','tourney_submissions','chat_rooms')
  union all
  select 'enum', cl.relname::text, a.attname::text || ' (' || t.typname || ')',
         (select string_agg(e.enumlabel, ', ' order by e.enumsortorder) from pg_enum e where e.enumtypid = t.oid)
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid join pg_namespace n on n.oid = cl.relnamespace
    join pg_type t on t.oid = a.atttypid
   where n.nspname = 'public' and a.attnum > 0 and not a.attisdropped and t.typtype = 'e'
     and cl.relname in ('tournaments','tournament_captains','tournament_roster','tournament_join_requests','tournament_roster_prelim','tournament_matches','tournament_groups','tournament_group_members','tournament_match_runs','tournament_rating_days','tournament_match_rating','tournament_payments','tournament_match_goals','tournament_mvp_votes','tournament_consents','tourney_submissions','chat_rooms')
  union all
  select 'unique', cl.relname::text, i.relname::text, pg_get_indexdef(i.oid)
    from pg_index x join pg_class i on i.oid = x.indexrelid join pg_class cl on cl.oid = x.indrelid join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and x.indisunique
     and cl.relname in ('tournaments','tournament_captains','tournament_roster','tournament_join_requests','tournament_roster_prelim','tournament_matches','tournament_groups','tournament_group_members','tournament_match_runs','tournament_rating_days','tournament_match_rating','tournament_payments','tournament_match_goals','tournament_mvp_votes','tournament_consents','tourney_submissions','chat_rooms')
  union all
  select 'trigger', cl.relname::text, t.tgname::text, pg_get_triggerdef(t.oid)
    from pg_trigger t join pg_class cl on cl.oid = t.tgrelid join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and not t.tgisinternal
     and cl.relname in ('tournaments','tournament_captains','tournament_roster','tournament_join_requests','tournament_roster_prelim','tournament_matches','tournament_groups','tournament_group_members','tournament_match_runs','tournament_rating_days','tournament_match_rating','tournament_payments','tournament_match_goals','tournament_mvp_votes','tournament_consents','tourney_submissions','chat_rooms')
) x
order by kind, tbl, name
limit 99;
