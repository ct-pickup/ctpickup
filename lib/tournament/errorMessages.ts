import { NextResponse } from "next/server";

/**
 * Plain-language sentences for the machine codes the tournament roster, claim and payment routes return.
 *
 * The released mobile app shows the `error` field as-is (it only turns a few known code names into its own text),
 * so a plain sentence goes in `error` and the old machine code moves to its own field, `code`.
 * Codes the released app already recognises by name stay in `error` (see CODES_THE_APP_MATCHES) and get the sentence
 * in `message` instead, so nothing that works today stops working.
 */

export const TRAVEL_RANGE_MESSAGE =
  "That player lives outside this tournament's travel range. Ask the organizer if you'd like to make an exception.";

export const TOURNAMENT_ERROR_MESSAGES: Record<string, string> = {
  player_outside_tournament_drive_range: TRAVEL_RANGE_MESSAGE,
  // roster
  missing_fields: "Something was missing from that request. Please try again.",
  missing_action: "Something went wrong. Please update the app and try again.",
  invalid_body: "Something went wrong. Please try again.",
  unknown_action: "Something went wrong. Please update the app and try again.",
  missing_roster_id: "We could not tell which player you meant. Please try again.",
  missing_request_id: "We could not tell which request you meant. Please try again.",
  missing_captain_id: "We could not tell which team you meant. Please try again.",
  missing_tournament_id: "We could not tell which tournament you meant. Please try again.",
  forbidden: "You do not have permission to do that.",
  not_found: "We could not find that. It may have been removed.",
  tournament_not_found: "We could not find that tournament.",
  tournament_mismatch: "That team belongs to a different tournament.",
  captain_not_found: "We could not find that team.",
  invalid_team: "That team is not part of this tournament.",
  captain_not_confirmed: "Your team spot has to be confirmed before you can manage your roster.",
  team_not_confirmed: "That team is not confirmed yet, so it cannot take players.",
  player_not_found: "We could not find a player with that username or email.",
  cannot_invite_self: "You are already the captain of this team.",
  cannot_join_own_team: "You are the captain of this team.",
  roster_full: "This team's roster is full.",
  already_on_roster: "That player is already on this team.",
  request_already_pending: "You already asked to join this team. Waiting for the captain to answer.",
  not_pending: "That request was already answered.",
  invalid_status: "That is not a valid choice.",
  save_failed: "We could not save that. Please try again.",
  region_mismatch: "This tournament is not in your area.",
  // claim
  missing_name: "Please enter your name.",
  missing_instagram: "Please enter your Instagram handle.",
  missing_team_name: "Please enter a team name.",
  expected_players_invalid: "Please choose a valid number of players for your team.",
  no_active_tournament: "There is no tournament open for team claims right now.",
  unavailable: "That is not available right now. Please try again in a moment.",
  // payment
  payment_mode_unavailable: "We could not check how this tournament takes payment. Please try again.",
  checkout_already_started: "A payment for this team is already in progress. Finish that one or wait a few minutes.",
  tournament_full: "This tournament already has all of its teams, so no more team spots can be paid for. Contact staff if you need help.",
  groups_already_drawn: "The groups have already been drawn, so team spots can no longer be paid for.",
  server_error: "Something went wrong on our side. Please try again.",
};

/**
 * Codes the released app recognises by name inside `error` (field-tournament.tsx and CaptainClaimModal.tsx).
 * They keep their code in `error`; the sentence goes in `message`.
 */
export const CODES_THE_APP_MATCHES = new Set([
  "captain_slots_full",
  "instagram_already_on_active_team",
  "account_not_approved",
  "waiver_required",
  "no_captain_claim",
  "already_confirmed",
  "captain_not_verified",
  "claim_expired_reclaim",
  "payments_handled_outside_app",
]);

export function plainTournamentError(code: string): string {
  return TOURNAMENT_ERROR_MESSAGES[code] ?? "Something went wrong. Please try again.";
}

/** JSON body: plain sentence in `error`, old machine code in `code` (or code kept in `error` for names the old app matches). */
export function tournamentErrorBody(code: string, extra?: Record<string, unknown>): Record<string, unknown> {
  if (CODES_THE_APP_MATCHES.has(code)) {
    return { error: code, code, message: plainTournamentError(code), ...extra };
  }
  return { error: plainTournamentError(code), code, ...extra };
}

export function tournamentError(code: string, status: number, extra?: Record<string, unknown>): NextResponse {
  return NextResponse.json(tournamentErrorBody(code, extra), { status });
}
