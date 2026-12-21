import { rankGroupByRule, tieNote } from "@/lib/tournament/tiebreak";
import { type StandingLike } from "@/lib/tournament/knockoutPairing";

/**
 * One definition of "the table in the official order", shared by the admin scoring page and the public live page, so the two can never
 * disagree about who is in 6th. (It used to live inside the admin bracket route.)
 */

export type RankedRow = { group_id: string; team_id: string; rank: number; note: string | null; capped_goal_difference: number | null; strength_of_schedule: number | null };

/** Every group's table in the order the tournament's tiebreaker gives, with a plain note for a place settled by a tiebreaker. */
export function rankedStandings(rule: Parameters<typeof rankGroupByRule>[0], members: Record<string, unknown>[], matches: Record<string, unknown>[]): RankedRow[] {
  const byGroup = new Map<string, StandingLike[]>();
  for (const m of members) {
    const gid = String(m.group_id);
    byGroup.set(gid, [...(byGroup.get(gid) ?? []), { team_id: String(m.team_id), points: Number(m.points) || 0, goal_difference: Number(m.goal_difference) || 0, goals_for: Number(m.goals_for) || 0, wins: Number(m.wins) || 0, draws: Number(m.draws) || 0, losses: Number(m.losses) || 0, tiebreak_draw: m.tiebreak_draw == null ? null : Number(m.tiebreak_draw) }]);
  }
  const groupMatches = matches
    .filter((m) => String(m.stage) === "group")
    .map((m) => ({ team_a_id: (m.team_a_id as string | null) ?? null, team_b_id: (m.team_b_id as string | null) ?? null, score_a: (m.score_a as number | null) ?? null, score_b: (m.score_b as number | null) ?? null, completed_at: (m.completed_at as string | null) ?? null }));
  const out: RankedRow[] = [];
  for (const [gid, list] of byGroup) {
    for (const r of rankGroupByRule(rule, list, groupMatches)) {
      out.push({ group_id: gid, team_id: r.team_id, rank: r.rank, note: tieNote(r), capped_goal_difference: r.capped_goal_difference, strength_of_schedule: r.strength_of_schedule });
    }
  }
  return out;
}
