# Values the tournament code writes to fixed-set text columns

Compare this against production with `scripts/tournament-schema/tournament_value_rules.sql`. Every row names the file and line that writes the value; a test checks each line still contains it.

Tables with NO fixed-set text column written by the code: `tournament_roster_prelim`, `tournament_group_members` (numbers only: wins, draws, losses, goals, points, seed, pot), `tournament_match_runs`, `tournament_rating_days`, `tournament_match_goals`, `tournament_mvp_votes`. Free text (names, Instagram, messages) is not listed.

| Table | Column | Value the code writes | File:line | What production's rule says |
|---|---|---|---|---|
| `tournament_captains` | `status` | claim_rejected | `app/api/admin/tournaments/route.ts:430` | status check (9 values): NOT allowed until migration 20261204 |
| `tournament_captains` | `status` | released_expired | `app/api/stripe/create-checkout-session/route.ts:24` | allowed |
| `tournament_captains` | `status` | released_expired | `app/api/tournament/public/route.ts:34` | allowed |
| `tournament_captains` | `status` | payment_pending | `app/api/stripe/create-checkout-session/route.ts:135` | allowed |
| `tournament_captains` | `status` | payment_received | `app/api/stripe/webhook/route.ts:219` | allowed |
| `tournament_captains` | `status` | payment_received | `lib/tournament/manualPayment.ts:100` | allowed |
| `tournament_captains` | `status` | claim_submitted | `app/api/tournament/captain/submit-claim/route.ts:127` | allowed |
| `tournament_captains` | `status` | claim_submitted | `lib/tournament/manualPayment.ts:151` | allowed |
| `tournament_captains` | `payment_method` | stripe | `app/api/stripe/webhook/route.ts:220` | payment method check (stripe, zelle, paypal, manual): allowed |
| `tournament_captains` | `payment_method` | manual | `lib/tournament/manualPayment.ts:100` | allowed since PR 35's migration |
| `tournament_captains` | `payment_method` | null | `lib/tournament/manualPayment.ts:151` | allowed (null passes a check) |
| `tournament_payments` | `method` | stripe | `app/api/stripe/create-checkout-session/route.ts:193` | unknown: run the query |
| `tournament_payments` | `status` | pending | `app/api/stripe/create-checkout-session/route.ts:197` | unknown: run the query |
| `tournament_payments` | `status` | captured | `app/api/stripe/webhook/route.ts:213` | unknown: run the query |
| `tournament_payments` | `status` | refunded | `lib/tournament/refundPaidCaptainsOnTournamentCancel.ts:38` | unknown: run the query |
| `tournament_roster` | `status` | invited | `app/api/tournament/roster/route.ts:306` | unknown (repo migration: invited, accepted, declined) |
| `tournament_roster` | `status` | invited | `app/api/tournament/roster/route.ts:331` | unknown (repo migration: invited, accepted, declined) |
| `tournament_roster` | `status` | accepted or declined | `app/api/tournament/roster/route.ts:359` | unknown (repo migration: invited, accepted, declined) |
| `tournament_roster` | `status` | accepted | `app/api/tournament/roster/route.ts:564` | unknown (repo migration: invited, accepted, declined) |
| `tournament_roster` | `status` | accepted | `app/api/tournament/roster/route.ts:577` | unknown (repo migration: invited, accepted, declined) |
| `tournament_join_requests` | `status` | pending | `app/api/tournament/roster/route.ts:465` | unknown (repo migration: pending, approved, declined) |
| `tournament_join_requests` | `status` | pending | `app/api/tournament/roster/route.ts:483` | unknown (repo migration: pending, approved, declined) |
| `tournament_join_requests` | `status` | declined | `app/api/tournament/roster/route.ts:529` | unknown (repo migration: pending, approved, declined) |
| `tournament_join_requests` | `status` | approved | `app/api/tournament/roster/route.ts:589` | unknown (repo migration: pending, approved, declined) |
| `tournament_matches` | `stage` | group | `app/api/admin/tournaments/bracket/route.ts:333` | unknown: run the query |
| `tournament_matches` | `stage` | sf or qf | `app/api/admin/tournaments/bracket/route.ts:600` | unknown: run the query |
| `tournament_matches` | `stage` | qf, sf and final | `lib/tournament/bracketLogic.ts:10` | unknown: run the query (written by lib/tournament/logScore.ts:75 from this list) |
| `tournament_matches` | `group_name` | A, B, C | `lib/tournament/seededDraw.ts:24` | unknown: run the query (written by app/api/admin/tournaments/bracket/route.ts:334) |
| `tournament_groups` | `group_name` | A, B, C | `lib/tournament/seededDraw.ts:24` | unknown: run the query (written by app/api/admin/tournaments/bracket/route.ts:307) |
| `tournaments` | `payment_mode` | manual | `app/api/admin/tournaments/route.ts:259` | repo migration 20261107: stripe or manual |
| `tournaments` | `payment_mode` | next | `app/api/admin/tournaments/route.ts:345` | repo migration 20261107: stripe or manual (the value is stripe or manual after parsePaymentMode) |
| `tourney_submissions` | `decision` | pending, confirmed, standby, rejected | `app/api/admin/tournaments/route.ts:22` | unknown: run the query (written at route.ts:383) |
| `tourney_submissions` | `meta.source (inside a json column)` | tournament_intake_v6 | `app/api/tournament/intake/route.ts:291` | not a column rule |
| `tournament_consents` | `consent_version` | tournament_rules_v1 | `app/api/tournament/consent/route.ts:23` | unknown: run the query |
| `tournament_match_rating` | `reason` | not_rated, not_scored | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:268` | written by a database function; the table has no check rule in the repo |
| `tournament_match_rating` | `reason` | too_few_players | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:293` | as above |
| `tournament_match_rating` | `reason` | teams_incomplete | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:294` | as above |
| `tournament_match_rating` | `reason` | teams_uneven | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:295` | as above |
| `tournament_match_rating` | `reason` | not_scored | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:302` | as above |
| `tournament_match_rating` | `reason` | not_counted | `supabase/migrations/20261108000000_tournament_uneven_teams.sql:364` | as above |
| `chat_rooms` | `room_type` | tournament_team | `lib/chat/tournamentTeamRoom.ts:3` | unknown: run the query (a chat table; written at tournamentTeamRoom.ts:53) |
