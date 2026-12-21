#!/bin/bash
# Builds the dress rehearsal database ("rehearsal"): the scratch database plus every table and column the tournament routes use,
# production's two real constraints, and the migration files that are on main. Throwaway only: it DROPS the database named on the command line.
#   __tests__/sql/scratch-setup/rehearsal.sh [dbname]     (default: rehearsal)
# REHEARSAL_PENDING_FIXES=0 leaves out the two pending fix migrations (manual payment method, claim_rejected status) to show what breaks without them.
set -u
DB="${1:-rehearsal}"
DIR="$(cd "$(dirname "$0")" && pwd)"
MIG="$DIR/../../../supabase/migrations"
bash "$DIR/setup.sh" "$DB" >/dev/null 2>&1 || { echo "setup.sh failed"; exit 1; }
run() { psql -q -v ON_ERROR_STOP=0 -d "$DB" -f "$1" 2>&1 | grep -i "error" | grep -v "already exists" | head -3; }
run "$DIR/30_rehearsal_schema.sql"
# the scratch stand-in for the player_cards view has a different shape from production; the real migration builds the real one
psql -q -d "$DB" -c "drop view if exists public.player_cards cascade" >/dev/null 2>&1
for f in 20261102000000_player_cards_exact_rating.sql 20261102000100_player_cards_attendance_reliability.sql 20261107000000_tournament_manual_payments.sql 20261109000000_tournament_group_draw_seeds.sql 20261203000000_tournament_join_requests_requester_column.sql \
         20261205000000_tournament_invite_travel_range.sql 20261206000000_tournament_size_and_groups.sql 20261220000000_tournament_custom_schedule.sql 20261221000000_team_score_reports.sql; do run "$MIG/$f"; done
if [ "${REHEARSAL_PENDING_FIXES:-1}" != "0" ]; then run "$DIR/31_rehearsal_pending_fixes.sql"; fi
run "$DIR/32_rehearsal_postgrest_roles.sql"
echo "Built $DB"
