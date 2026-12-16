-- The rules on the three roster tables, as production has them. READ ONLY. Run it before applying anything.
-- Tables: tournament_roster, tournament_join_requests, tournament_roster_prelim.
-- One result, labeled rows (kind, tbl, name, definition), well under 100 rows. Kinds:
--   column      every column with type, nullability and default
--   constraint  every primary key, foreign key, unique and check rule, in Postgres's own words
--   index       every index (a unique index acts like a unique rule)
--   rls         whether row level security is switched on for the table
--   policy      every row level security policy (who may do what)
--   trigger     every trigger (not the ones Postgres adds itself)
select kind, tbl, name, definition
from (
  select 'column' as kind, c.table_name::text as tbl, c.column_name::text as name,
         c.data_type || case when c.is_nullable = 'NO' then ' not null' else '' end
           || coalesce(' default ' || c.column_default, '') as definition,
         c.ordinal_position::int as ord
    from information_schema.columns c
   where c.table_schema = 'public'
     and c.table_name in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
  union all
  select 'constraint', cl.relname::text, k.conname::text, pg_get_constraintdef(k.oid), 0
    from pg_constraint k join pg_class cl on cl.oid = k.conrelid join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and cl.relname in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
  union all
  select 'index', i.tablename::text, i.indexname::text, i.indexdef, 0
    from pg_indexes i
   where i.schemaname = 'public' and i.tablename in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
  union all
  select 'rls', cl.relname::text, 'row level security',
         case when cl.relrowsecurity then 'ON' else 'off' end || case when cl.relforcerowsecurity then ' (forced)' else '' end, 0
    from pg_class cl join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and cl.relname in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
  union all
  select 'policy', p.tablename::text, p.policyname::text,
         p.cmd || ' for ' || array_to_string(p.roles, ',') || ' ' || p.permissive
           || coalesce(' using (' || p.qual || ')', '') || coalesce(' with check (' || p.with_check || ')', ''), 0
    from pg_policies p
   where p.schemaname = 'public' and p.tablename in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
  union all
  select 'trigger', cl.relname::text, t.tgname::text, pg_get_triggerdef(t.oid), 0
    from pg_trigger t join pg_class cl on cl.oid = t.tgrelid join pg_namespace n on n.oid = cl.relnamespace
   where n.nspname = 'public' and cl.relname in ('tournament_roster', 'tournament_join_requests', 'tournament_roster_prelim')
     and not t.tgisinternal
) x
order by kind, tbl, ord, name
limit 99;
