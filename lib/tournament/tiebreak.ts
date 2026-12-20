import { rankGroup, stableDrawValue, type GroupMatchLike, type StandingLike } from "@/lib/tournament/knockoutPairing";

/**
 * How one group table is ordered when teams are level on points, as a per-tournament setting. Pure: no database, no React.
 *
 *   standard   the rules the app has always used: points, goal difference, goals scored, then the head-to-head among the teams still level,
 *              then the stored draw. This is the default, so no existing tournament changes. It is the old rankGroup, called unchanged.
 *   frost_cup  points first, then, among teams level on points, in this order:
 *                1. goal difference with every game capped at +4 / -4
 *                2. strength of schedule: the total points of the opponents the team played (one count per game played)
 *                3. total goals scored
 *                4. head-to-head, but only when exactly TWO teams are still level at this step
 *                5. the stored random draw
 *              A step only looks at the teams the steps before it could not separate.
 */

export const TIEBREAK_RULES = ["standard", "frost_cup"] as const;
export type TiebreakRule = (typeof TIEBREAK_RULES)[number];
export const DEFAULT_TIEBREAK_RULE: TiebreakRule = "standard";

export const TIEBREAK_LABEL: Record<TiebreakRule, string> = {
  standard: "Standard",
  frost_cup: "Frost Cup",
};

/** One plain sentence per rule, shown next to the setting. */
export const TIEBREAK_DESCRIPTION: Record<TiebreakRule, string> = {
  standard: "Points, then goal difference, then goals scored, then the head-to-head among the teams still level, then the stored draw.",
  frost_cup:
    "Points, then goal difference with each game capped at +4 or -4, then the total points of the opponents played, then goals scored, then the head-to-head (only when exactly two teams are still level), then the stored draw.",
};

/** Anything that is not a known rule reads as the default, so a bad or missing value never changes a tournament. */
export function parseTiebreakRule(raw: unknown): TiebreakRule {
  const s = String(raw ?? "").trim().toLowerCase();
  return (TIEBREAK_RULES as readonly string[]).includes(s) ? (s as TiebreakRule) : DEFAULT_TIEBREAK_RULE;
}

/** The most one game can move the capped goal difference of either team. */
export const GOAL_DIFFERENCE_CAP = 4;

/** Which step settled a team's place among the teams it was level with. */
export type DecidedBy = "capped_goal_difference" | "strength_of_schedule" | "goals_scored" | "head_to_head" | "draw";

export const DECIDED_BY_TEXT: Record<DecidedBy, string> = {
  capped_goal_difference: "goal difference (capped at 4 a game)",
  strength_of_schedule: "strength of schedule",
  goals_scored: "goals scored",
  head_to_head: "the game between the two",
  draw: "the stored draw",
};

export type RankedTeam = StandingLike & {
  /** 1 for the top of the table. */
  rank: number;
  /** Set only for a team that was level on points with another: the step that separated it. */
  decided_by: DecidedBy | null;
  /** Frost Cup columns, shown to the admin. Null under the standard rule. */
  capped_goal_difference: number | null;
  strength_of_schedule: number | null;
};

type Played = { a: string; b: string; ga: number; gb: number };

function playedGames(matches: readonly GroupMatchLike[]): Played[] {
  const out: Played[] = [];
  for (const m of matches) {
    if (m.completed_at == null || m.team_a_id == null || m.team_b_id == null || m.score_a == null || m.score_b == null) continue;
    const ga = Number(m.score_a);
    const gb = Number(m.score_b);
    if (!Number.isFinite(ga) || !Number.isFinite(gb)) continue;
    out.push({ a: String(m.team_a_id), b: String(m.team_b_id), ga, gb });
  }
  return out;
}

const clamp = (n: number) => Math.max(-GOAL_DIFFERENCE_CAP, Math.min(GOAL_DIFFERENCE_CAP, n));

/** Goal difference with every game capped at +4 / -4, per team. */
export function cappedGoalDifferences(teamIds: readonly string[], matches: readonly GroupMatchLike[]): Map<string, number> {
  const out = new Map<string, number>(teamIds.map((t) => [t, 0]));
  for (const g of playedGames(matches)) {
    if (!out.has(g.a) || !out.has(g.b)) continue;
    out.set(g.a, out.get(g.a)! + clamp(g.ga - g.gb));
    out.set(g.b, out.get(g.b)! + clamp(g.gb - g.ga));
  }
  return out;
}

/** Total points of every opponent a team played (one count per game). A team that has played nobody has 0. */
export function strengthsOfSchedule(members: readonly StandingLike[], matches: readonly GroupMatchLike[]): Map<string, number> {
  const points = new Map<string, number>(members.map((m) => [m.team_id, m.points]));
  const out = new Map<string, number>(members.map((m) => [m.team_id, 0]));
  for (const g of playedGames(matches)) {
    if (!points.has(g.a) || !points.has(g.b)) continue;
    out.set(g.a, out.get(g.a)! + points.get(g.b)!);
    out.set(g.b, out.get(g.b)! + points.get(g.a)!);
  }
  return out;
}

const drawOf = (t: StandingLike) =>
  t.tiebreak_draw != null && Number.isFinite(Number(t.tiebreak_draw)) ? Number(t.tiebreak_draw) : stableDrawValue(t.team_id);

/** The winner of the one game the two played, or null when they drew or never met. */
function headToHeadWinner(a: string, b: string, matches: readonly GroupMatchLike[]): string | null {
  let pa = 0;
  let pb = 0;
  for (const g of playedGames(matches)) {
    if (g.a === a && g.b === b) {
      if (g.ga > g.gb) pa += 3;
      else if (g.gb > g.ga) pb += 3;
      else {
        pa += 1;
        pb += 1;
      }
    } else if (g.a === b && g.b === a) {
      if (g.ga > g.gb) pb += 3;
      else if (g.gb > g.ga) pa += 3;
      else {
        pa += 1;
        pb += 1;
      }
    }
  }
  return pa > pb ? a : pb > pa ? b : null;
}

/** Splits `teams` into runs of equal `value`, best first. */
function partition<T>(teams: readonly T[], value: (t: T) => number): T[][] {
  const sorted = [...teams].sort((x, y) => value(y) - value(x));
  const out: T[][] = [];
  for (const t of sorted) {
    const last = out[out.length - 1];
    if (last && value(last[0]!) === value(t)) last.push(t);
    else out.push([t]);
  }
  return out;
}

/**
 * The Frost Cup order of one group. Returns every team with its rank and, for teams that were level on points, the step that settled it.
 */
export function rankFrostCup(members: readonly StandingLike[], matches: readonly GroupMatchLike[]): RankedTeam[] {
  const ids = members.map((m) => m.team_id);
  const capped = cappedGoalDifferences(ids, matches);
  const sos = strengthsOfSchedule(members, matches);
  const decided = new Map<string, DecidedBy>();
  const steps: { by: DecidedBy; value: (t: StandingLike) => number }[] = [
    { by: "capped_goal_difference", value: (t) => capped.get(t.team_id) ?? 0 },
    { by: "strength_of_schedule", value: (t) => sos.get(t.team_id) ?? 0 },
    { by: "goals_scored", value: (t) => t.goals_for },
  ];

  const refine = (level: StandingLike[], step: number): StandingLike[] => {
    if (level.length === 1) return level;
    if (step < steps.length) {
      const parts = partition(level, steps[step]!.value);
      if (parts.length > 1) for (const p of parts) for (const t of p) decided.set(t.team_id, steps[step]!.by);
      return parts.flatMap((p) => refine(p, step + 1));
    }
    // Every number is equal. Exactly two teams level: their game decides it. Otherwise (three or more, or the game was a draw): the draw.
    if (level.length === 2) {
      const winner = headToHeadWinner(level[0]!.team_id, level[1]!.team_id, matches);
      if (winner) {
        const first = level.find((t) => t.team_id === winner)!;
        const second = level.find((t) => t.team_id !== winner)!;
        decided.set(first.team_id, "head_to_head");
        decided.set(second.team_id, "head_to_head");
        return [first, second];
      }
    }
    const ordered = [...level].sort((a, b) => drawOf(b) - drawOf(a) || a.team_id.localeCompare(b.team_id));
    for (const t of ordered) decided.set(t.team_id, "draw");
    return ordered;
  };

  const ordered = partition(members, (t) => t.points).flatMap((run) => refine(run, 0));
  return ordered.map((t, i) => ({
    ...t,
    rank: i + 1,
    decided_by: decided.get(t.team_id) ?? null,
    capped_goal_difference: capped.get(t.team_id) ?? 0,
    strength_of_schedule: sos.get(t.team_id) ?? 0,
  }));
}

/** One group's table in the order the rule gives. */
export function rankGroupByRule(rule: TiebreakRule, members: readonly StandingLike[], matches: readonly GroupMatchLike[]): RankedTeam[] {
  if (rule === "frost_cup") return rankFrostCup(members, matches);
  return rankGroup(members, matches).map((t, i) => ({ ...t, rank: i + 1, decided_by: null, capped_goal_difference: null, strength_of_schedule: null }));
}

/** A plain sentence for a team whose place was settled by a tiebreaker, or null. */
export function tieNote(team: Pick<RankedTeam, "decided_by">): string | null {
  return team.decided_by ? `Level on points. Settled by ${DECIDED_BY_TEXT[team.decided_by]}.` : null;
}
