import { isKnockoutStage, STAGE_LABEL, type KnockoutStage } from "@/lib/tournament/bracketLogic";
import type { LiveBoard, LiveMatch } from "@/lib/tournament/liveBoard";
import type { PublicSlot } from "@/lib/tournament/publicBracket";

/** Pure helpers that shape a LiveBoard for the phone screen. No React, no database, so the tests can run them directly. */

export type Result = "W" | "D" | "L";

export type TeamGame = {
  match: LiveMatch;
  opponent: string;
  /** This team's goals and the opponent's, once a score exists. */
  own: number | null;
  opp: number | null;
  result: Result | null;
  status: LiveMatch["status"];
};

const byTimeThenField = (a: LiveMatch, b: LiveMatch) => {
  const ta = a.scheduled_at ? Date.parse(a.scheduled_at) : Number.POSITIVE_INFINITY;
  const tb = b.scheduled_at ? Date.parse(b.scheduled_at) : Number.POSITIVE_INFINITY;
  return ta - tb || (a.field_number ?? 99) - (b.field_number ?? 99) || a.match_number - b.match_number;
};

export function teamNames(board: Pick<LiveBoard, "teams">): Map<string, string> {
  return new Map(board.teams.map((t) => [t.id, t.name]));
}

/** Every match a team plays or may play (group games, then knockout games it is already in), in the order they are played. */
export function gamesForTeam(board: Pick<LiveBoard, "teams" | "matches">, teamId: string): TeamGame[] {
  const names = teamNames(board);
  return board.matches
    .filter((m) => !m.is_bye && (m.team_a_id === teamId || m.team_b_id === teamId))
    .sort(byTimeThenField)
    .map((m) => {
      const isA = m.team_a_id === teamId;
      const oppId = isA ? m.team_b_id : m.team_a_id;
      const own = isA ? m.score_a : m.score_b;
      const opp = isA ? m.score_b : m.score_a;
      const done = m.status === "final" && own != null && opp != null;
      let result: Result | null = null;
      if (done) {
        if (own! > opp!) result = "W";
        else if (own! < opp!) result = "L";
        else if (m.won_on_penalties && m.winner_id) result = m.winner_id === teamId ? "W" : "L";
        else result = "D";
      }
      return { match: m, opponent: (oppId && names.get(oppId)) || "To be decided", own, opp, result, status: m.status };
    });
}

/** The game to show first: one being played now, otherwise the first one not yet played. Null when all are done. */
export function nextGame(games: readonly TeamGame[]): TeamGame | null {
  return games.find((g) => g.status === "in_progress") ?? games.find((g) => g.status === "scheduled") ?? null;
}

/** All games grouped by start time (a "time slot"), for the "All games" view. */
export function slotsByTime(matches: readonly LiveMatch[]): { key: string; at: string | null; matches: LiveMatch[] }[] {
  const out = new Map<string, { key: string; at: string | null; matches: LiveMatch[] }>();
  for (const m of [...matches].filter((x) => !x.is_bye).sort(byTimeThenField)) {
    const key = m.scheduled_at ?? `n${m.stage}`;
    const slot = out.get(key) ?? { key, at: m.scheduled_at, matches: [] };
    slot.matches.push(m);
    out.set(key, slot);
  }
  return [...out.values()];
}

export type BracketRound = {
  stage: KnockoutStage;
  label: string;
  items: (
    | { kind: "match"; match: LiveMatch }
    | { kind: "slot"; slot: PublicSlot }
  )[];
};

/** Knockout rounds in order, each holding the real matches and the "winner of ..." slots still waiting for teams. */
export function bracketRounds(board: Pick<LiveBoard, "matches" | "upcoming">): BracketRound[] {
  const rounds: BracketRound[] = [];
  for (const stage of ["qf", "sf", "final"] as const) {
    const matches = board.matches.filter((m) => m.stage === stage).sort((a, b) => a.match_number - b.match_number);
    const slots = board.upcoming.filter((s) => s.stage === stage).sort((a, b) => a.slot - b.slot);
    const items: BracketRound["items"] = [
      ...matches.map((match) => ({ kind: "match" as const, match })),
      ...slots.map((slot) => ({ kind: "slot" as const, slot })),
    ];
    if (items.length) rounds.push({ stage, label: STAGE_LABEL[stage], items });
  }
  return rounds;
}

/** Ids of teams already in the playoffs (in any knockout match or slot), so the table can mark them. */
export function playoffTeamIds(board: Pick<LiveBoard, "matches" | "upcoming">): Set<string> {
  const ids = new Set<string>();
  for (const m of board.matches) {
    if (!isKnockoutStage(m.stage)) continue;
    if (m.team_a_id) ids.add(m.team_a_id);
    if (m.team_b_id) ids.add(m.team_b_id);
  }
  for (const s of board.upcoming) {
    if (s.team_a_id) ids.add(s.team_a_id);
    if (s.team_b_id) ids.add(s.team_b_id);
  }
  return ids;
}

/** True when any match is being played right now. */
export function anyLive(matches: readonly LiveMatch[]): boolean {
  return matches.some((m) => m.status === "in_progress");
}
