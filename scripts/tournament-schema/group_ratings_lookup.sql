-- READ ONLY. Looks up each person below and shows their account, stars, verified and reliability. Changes nothing.
-- Run it in the Supabase SQL Editor. One result set (all columns are text). No emails, no Instagram handles, no raw 0-100 scores.
-- Matching: first name and last name, any letter case, extra spaces ignored, and common short forms of the FIRST name (Sam/Samuel,
-- Mo/Mohammed, Matt/Matthew ...; see the alias list). Josai and Joshua are NOT linked. Every candidate account is listed with how many matched.
-- Each group ends with a summary row. unrated = no rated game yet and no hand-set rating by an admin (same rule as the Ratings page).
with wanted(ord, grp_ord, grp, typed, first_n, last_n) as (
  values
    (1,  1, 'Group 1 (Joey)', 'Joey Nicolia', 'joey', 'nicolia'),
    (2,  1, 'Group 1 (Joey)', 'Clem Cartwright', 'clem', 'cartwright'),
    (3,  1, 'Group 1 (Joey)', 'Arlo Sollinger', 'arlo', 'sollinger'),
    (4,  1, 'Group 1 (Joey)', 'Josai Vereen', 'josai', 'vereen'),
    (5,  1, 'Group 1 (Joey)', 'Matt Stanislavsky', 'matt', 'stanislavsky'),
    (6,  1, 'Group 1 (Joey)', 'Gavin Krauss', 'gavin', 'krauss'),
    (7,  1, 'Group 1 (Joey)', 'Will Stillman', 'will', 'stillman'),
    (8,  2, 'Group 2 (KKB)', 'Mohammed Kane', 'mohammed', 'kane'),
    (9,  2, 'Group 2 (KKB)', 'Oury Diane', 'oury', 'diane'),
    (10, 2, 'Group 2 (KKB)', 'Joshua Bolma', 'joshua', 'bolma'),
    (11, 2, 'Group 2 (KKB)', 'Max Fujimori', 'max', 'fujimori'),
    (12, 2, 'Group 2 (KKB)', 'Dylan Hoke', 'dylan', 'hoke'),
    (13, 2, 'Group 2 (KKB)', 'Mo Nuhu', 'mo', 'nuhu'),
    (14, 3, 'Group 3 (Owen Coffey)', 'Owen Coffey', 'owen', 'coffey'),
    (15, 3, 'Group 3 (Owen Coffey)', 'Arata Yamazaki', 'arata', 'yamazaki'),
    (16, 3, 'Group 3 (Owen Coffey)', 'JP Lockwood', 'jp', 'lockwood'),
    (17, 3, 'Group 3 (Owen Coffey)', 'Aaron Guerrero', 'aaron', 'guerrero'),
    (18, 3, 'Group 3 (Owen Coffey)', 'Sam Mullen', 'sam', 'mullen'),
    (19, 3, 'Group 3 (Owen Coffey)', 'Nate Dunlop', 'nate', 'dunlop'),
    (20, 4, 'Group 4 (Brandon Marcal)', 'Brandon Marcal', 'brandon', 'marcal'),
    (21, 4, 'Group 4 (Brandon Marcal)', 'Daniel Olivera', 'daniel', 'olivera'),
    (22, 4, 'Group 4 (Brandon Marcal)', 'Matthew Rocha', 'matthew', 'rocha'),
    (23, 4, 'Group 4 (Brandon Marcal)', 'Matthew Dos Santos', 'matthew', 'dos santos'),
    (24, 4, 'Group 4 (Brandon Marcal)', 'Bamfa Fofana', 'bamfa', 'fofana'),
    (25, 4, 'Group 4 (Brandon Marcal)', 'Jero Vasquez', 'jero', 'vasquez'),
    (26, 4, 'Group 4 (Brandon Marcal)', 'Gabe Souza', 'gabe', 'souza'),
    (27, 5, 'Amherst (What I found)', 'Riley Priddy', 'riley', 'priddy'),
    (28, 5, 'Amherst (What I found)', 'Andrew Tremante', 'andrew', 'tremante'),
    (29, 5, 'Amherst (What I found)', 'Aidan Curtis', 'aidan', 'curtis'),
    (30, 5, 'Amherst (What I found)', 'Finn Hoefer', 'finn', 'hoefer'),
    (31, 5, 'Amherst (What I found)', 'Juan Perez', 'juan', 'perez'),
    (32, 6, 'Next five', 'Kaden Zion', 'kaden', 'zion'),
    (33, 6, 'Next five', 'Kasen Scarperi', 'kasen', 'scarperi'),
    (34, 6, 'Next five', 'Tommy Broderick', 'tommy', 'broderick'),
    (35, 6, 'Next five', 'Lorenzo Galeano', 'lorenzo', 'galeano'),
    (36, 6, 'Next five', 'Lex Cox', 'lex', 'cox'),
    (37, 6, 'Next five', 'Ronan Kiter', 'ronan', 'kiter')
),
alias(a, b) as (
  values
    ('sam', 'samuel'), ('mo', 'mohammed'), ('mo', 'muhammad'), ('mo', 'mohamed'), ('matt', 'matthew'), ('will', 'william'),
    ('joey', 'joseph'), ('gabe', 'gabriel'), ('nate', 'nathan'), ('nate', 'nathaniel'), ('tommy', 'thomas'), ('tom', 'thomas'),
    ('tommy', 'tom'), ('andy', 'andrew'), ('drew', 'andrew'), ('dan', 'daniel'), ('danny', 'daniel'), ('josh', 'joshua'),
    ('max', 'maxwell'), ('max', 'maximilian'), ('lex', 'alexander'), ('alex', 'alexander')
),
alias_both as (select a, b from alias union select b, a from alias),
forms as (
  select w.ord, w.first_n as form, 'exact' as kind from wanted w
  union
  select w.ord, ab.b, 'short form' from wanted w join alias_both ab on ab.a = w.first_n
),
profile_names as (
  select p.id, p.first_name, p.last_name, p.username, p.approved,
         lower(regexp_replace(btrim(coalesce(p.first_name, '') || ' ' || coalesce(p.last_name, '')), '\s+', ' ', 'g')) as norm
    from public.profiles p
),
cands as (
  select distinct on (w.ord, pn.id) w.ord, pn.id, pn.first_name, pn.last_name, pn.username, pn.approved, f.kind
    from wanted w
    join forms f on f.ord = w.ord
    join profile_names pn on pn.norm = f.form || ' ' || w.last_n
   order by w.ord, pn.id, (f.kind = 'exact') desc
),
counts as (select ord, count(*) as n from cands group by ord),
detail as (
  select w.grp_ord, w.grp, w.ord, w.typed, c.id, c.first_name, c.last_name, c.username, c.approved, c.kind,
         coalesce(k.n, 0) as n,
         pr.star_rating, pr.verification, pr.reliability,
         (coalesce(pc.rated_games, 0) = 0
           and not exists (select 1 from public.admin_audit_log a where a.action = 'admin_set_rating' and a.detail ->> 'user_id' = c.id::text)) as unrated
    from wanted w
    left join cands c on c.ord = w.ord
    left join counts k on k.ord = w.ord
    left join public.player_ratings pr on pr.user_id = c.id
    left join public.player_cards pc on pc.user_id = c.id
),
person as (
  select grp_ord, grp, ord, max(n) as n,
         bool_or(n = 1 and coalesce(unrated, false)) as one_unrated
    from detail group by grp_ord, grp, ord
),
rows_out as (
  select grp_ord, 0 as part, ord, coalesce(first_name, '') || coalesce(' ' || last_name, '') as sort_name,
         grp as group_label,
         typed as name_typed,
         case when id is null then 'no account found' else regexp_replace(btrim(coalesce(first_name, '') || ' ' || coalesce(last_name, '')), '\s+', ' ', 'g') end as matched_full_name,
         username::text as username,
         case when n = 1 then 'yes' else 'no' end as exactly_one_match,
         n::text as candidates_matched,
         case when id is null then null else star_rating::text end as stars,
         case when id is null then null when unrated then 'yes' else 'no' end as unrated,
         case when id is null then null when coalesce(verification::text, 'self') <> 'self' then 'yes' else 'no' end as verified,
         case when id is null then null else round(reliability)::text end as reliability,
         case when id is null then null when approved is true then 'yes' else 'no' end as approved,
         case when id is null then null else kind end as matched_by
    from detail
  union all
  select grp_ord, 1, 9999, '', grp, '-- SUMMARY --',
         'people: ' || count(*) || ' | matched: ' || count(*) filter (where n >= 1) || ' | not found: ' || count(*) filter (where n = 0)
           || ' | several accounts (pick one): ' || count(*) filter (where n > 1) || ' | unrated (single match): ' || count(*) filter (where one_unrated),
         null, null, null, null, null, null, null, null, null
    from person group by grp_ord, grp
)
select group_label, name_typed, matched_full_name, username, exactly_one_match, candidates_matched, stars, unrated, verified, reliability, approved, matched_by
  from rows_out
 order by grp_ord, part, ord, sort_name;
