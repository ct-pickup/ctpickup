/**
 * Roster cap for a tournament team (the captain counts as one player).
 *
 * Each team stores `expected_players` (what the captain typed in the claim form, which is also the
 * team size the entry fee was charged for). Rosters may grow to at least DEFAULT_ROSTER_CAP, so a
 * team that said 6 can still fill up to 10. A team that chose more than 10 keeps its larger number.
 * The money side (what a team paid for) is untouched: see shared/tournamentPrice.ts.
 */
export const DEFAULT_ROSTER_CAP = 10;

export function effectiveRosterCap(expectedPlayers: unknown): number {
  const n = Math.floor(Number(expectedPlayers));
  return Math.max(DEFAULT_ROSTER_CAP, Number.isFinite(n) ? n : 0);
}

/** Open slots besides the captain, given pending invites and accepted players already counted. */
export function rosterSlotsOpen(expectedPlayers: unknown, used: number): number {
  return Math.max(0, effectiveRosterCap(expectedPlayers) - 1 - used);
}

export function rosterIsFull(expectedPlayers: unknown, used: number): boolean {
  return rosterSlotsOpen(expectedPlayers, used) <= 0;
}
