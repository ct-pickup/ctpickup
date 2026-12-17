-- Two read-only checks for the admin team tools. Run it in the Supabase SQL Editor. It changes nothing.
-- One result set with three columns: check_name, status, detail. Expected on a healthy database:
--   1_unique_index_captain_per_tournament  OK       the unique rule exists
--   2_players_on_two_teams                 OK       nobody is on two teams of one tournament
-- If check 1 says MISSING, a captain could in theory get two team rows in one tournament. If check 2 says PROBLEM, each extra row names
-- the tournament, the player and how many teams they are on (names are shown by id only, nothing private).
select check_name, status, detail
from (
  -- 1. Is there a unique index or rule on tournament_captains (tournament_id, user_id)?
  select '1_unique_index_captain_per_tournament' as check_name,
         case when exists (
           select 1
             from pg_index i
             join pg_class t on t.oid = i.indrelid
             join pg_namespace n on n.oid = t.relnamespace
            where n.nspname = 'public' and t.relname = 'tournament_captains' and i.indisunique
              and i.indnatts = 2
              and (select array_agg(a.attname::text order by a.attname::text)
                     from unnest(i.indkey::int2[]) k(attnum)
                     join pg_attribute a on a.attrelid = t.oid and a.attnum = k.attnum) = array['tournament_id', 'user_id']
         ) then 'OK' else 'MISSING' end as status,
         coalesce((select string_agg(pg_get_indexdef(i.indexrelid), ' | ')
                     from pg_index i join pg_class t on t.oid = i.indrelid join pg_namespace n on n.oid = t.relnamespace
                    where n.nspname = 'public' and t.relname = 'tournament_captains' and i.indisunique), 'no unique index on tournament_captains') as detail
  union all
  -- 2. Players on two teams of the same tournament (as captain or as an invited or accepted roster player; closed claims ignored).
  select '2_players_on_two_teams',
         case when exists (select 1 from (
           select tournament_id, user_id from (
             select c.tournament_id, c.user_id, c.id as team_id from public.tournament_captains c
              where c.status not in ('claim_rejected', 'released_expired', 'cancelled') and c.user_id is not null
             union
             select r.tournament_id, r.user_id, r.captain_id as team_id from public.tournament_roster r
               join public.tournament_captains c on c.id = r.captain_id
              where r.status in ('invited', 'accepted') and r.user_id is not null
                and c.status not in ('claim_rejected', 'released_expired', 'cancelled')
           ) x group by tournament_id, user_id having count(distinct team_id) > 1
         ) y) then 'PROBLEM' else 'OK' end,
         'players on more than one team: ' || (select count(*) from (
           select tournament_id, user_id from (
             select c.tournament_id, c.user_id, c.id as team_id from public.tournament_captains c
              where c.status not in ('claim_rejected', 'released_expired', 'cancelled') and c.user_id is not null
             union
             select r.tournament_id, r.user_id, r.captain_id as team_id from public.tournament_roster r
               join public.tournament_captains c on c.id = r.captain_id
              where r.status in ('invited', 'accepted') and r.user_id is not null
                and c.status not in ('claim_rejected', 'released_expired', 'cancelled')
           ) x group by tournament_id, user_id having count(distinct team_id) > 1
         ) z)::text
  union all
  -- 2b. One row per offending player: tournament id, player id, number of teams (empty when there are none).
  select '2_detail', 'PROBLEM',
         'tournament ' || tournament_id::text || ' player ' || user_id::text || ' on ' || n::text || ' teams'
    from (
      select tournament_id, user_id, count(distinct team_id) as n from (
        select c.tournament_id, c.user_id, c.id as team_id from public.tournament_captains c
         where c.status not in ('claim_rejected', 'released_expired', 'cancelled') and c.user_id is not null
        union
        select r.tournament_id, r.user_id, r.captain_id as team_id from public.tournament_roster r
          join public.tournament_captains c on c.id = r.captain_id
         where r.status in ('invited', 'accepted') and r.user_id is not null
           and c.status not in ('claim_rejected', 'released_expired', 'cancelled')
      ) x group by tournament_id, user_id having count(distinct team_id) > 1
    ) bad
) results
order by check_name;
