/**
 * Who qualifies from each group and who plays whom in the first knockout round. Pure.
 *
 * Two teams go through from every group (the winner and the runner-up). Stage names are the ones the app already knows: qf, sf, final.
 * Only the FIRST knockout round is stored by "Generate knockout". Later rounds are derived by bracketLogic.ts: winners are paired in
 * match order, so the ORDER of the rows below is part of the rule.
 *
 *   2 groups (A, B)          semi-finals:  A winner v B runner-up, then B winner v A runner-up.            Then the final.
 *   3 groups (A, B, C)       6 teams. Winners are seeds 1 to 3 and runners-up are seeds 4 to 6, each set ranked across the groups by
 *                            points per game, goal difference per game, goals per game, then the stored draw.
 *                            Quarter-finals (rows in this order):  seed 1 bye | seed 4 v seed 5 | seed 2 bye | seed 3 v seed 6
 *                            so the semi-finals are  seed 1 v winner(4 v 5)  and  seed 2 v winner(3 v 6).
 *                            If seed 3 and seed 6 come from the same group, seed 6 and seed 5 swap, so no one meets their own group early.
 *   4 groups (A, B, C, D)    8 teams. Quarter-finals (rows in this order):
 *                            A winner v B runner-up | C winner v D runner-up | B winner v A runner-up | D winner v C runner-up
 *                            so the semi-finals are  winner(A1 v B2) v winner(C1 v D2)  and  winner(B1 v A2) v winner(D1 v C2).
 *                            Teams of one group are always in different halves of the draw.
 *   1 group (one table)      the top 6 go through, ranked by the table. Quarter-finals (rows in this order):
 *                            1st bye | 4th v 5th | 2nd bye | 3rd v 6th
 *                            so the semi-finals are  1st v winner(4th v 5th)  and  2nd v winner(3rd v 6th).  Then the final.
 */

export type Qualifier = {
  team_id: string;
  /** Index of the group, 0 for A. */
  group: number;
  /** Points per game, goal difference per game, goals per game, stored draw: the ranking across groups. */
  strength: [number, number, number, number];
};

export type GroupFinish = { winner: Qualifier; runner: Qualifier };

export type KnockoutRow = { team_a_id: string; team_b_id: string | null; is_bye: boolean };
export type KnockoutFirstRound = { stage: "qf" | "sf"; rows: KnockoutRow[] };

function byStrength(a: Qualifier, b: Qualifier): number {
  for (let i = 0; i < 4; i++) {
    if (a.strength[i] !== b.strength[i]) return b.strength[i]! - a.strength[i]!;
  }
  return a.team_id.localeCompare(b.team_id);
}

export function planFirstKnockoutRound(finishes: readonly GroupFinish[]): KnockoutFirstRound | { error: string } {
  const g = finishes.length;
  const match = (a: Qualifier, b: Qualifier): KnockoutRow => ({ team_a_id: a.team_id, team_b_id: b.team_id, is_bye: false });
  const bye = (a: Qualifier): KnockoutRow => ({ team_a_id: a.team_id, team_b_id: null, is_bye: true });

  if (g === 2) {
    const [A, B] = finishes as [GroupFinish, GroupFinish];
    return { stage: "sf", rows: [match(A.winner, B.runner), match(B.winner, A.runner)] };
  }
  if (g === 3) {
    const winners = finishes.map((f) => f.winner).sort(byStrength);
    const runners = finishes.map((f) => f.runner).sort(byStrength);
    const [w1, w2, w3] = winners as [Qualifier, Qualifier, Qualifier];
    const [r1, r2, r3] = runners as [Qualifier, Qualifier, Qualifier];
    // seed 3 v seed 6, seed 4 v seed 5; swap 5 and 6 when seed 3 and seed 6 share a group
    const sixth = r3.group === w3.group ? r2 : r3;
    const fifth = r3.group === w3.group ? r3 : r2;
    return { stage: "qf", rows: [bye(w1), match(r1, fifth), bye(w2), match(w3, sixth)] };
  }
  if (g === 4) {
    const [A, B, C, D] = finishes as [GroupFinish, GroupFinish, GroupFinish, GroupFinish];
    return {
      stage: "qf",
      rows: [match(A.winner, B.runner), match(C.winner, D.runner), match(B.winner, A.runner), match(D.winner, C.runner)],
    };
  }
  return { error: `A knockout needs 2 to 4 groups, not ${g}.` };
}

/** How many teams go through from a single table, and the least a single table can have. */
export const SINGLE_GROUP_QUALIFIERS = 6;

/** One table, top 6 by the table order. `ranked` is every team in the table, best first. */
export function planSingleGroupKnockout(ranked: readonly string[]): KnockoutFirstRound | { error: string } {
  if (ranked.length < SINGLE_GROUP_QUALIFIERS) {
    return { error: `A single table needs at least ${SINGLE_GROUP_QUALIFIERS} teams for the ${SINGLE_GROUP_QUALIFIERS}-team knockout, not ${ranked.length}.` };
  }
  const [t1, t2, t3, t4, t5, t6] = ranked as [string, string, string, string, string, string];
  const match = (a: string, b: string): KnockoutRow => ({ team_a_id: a, team_b_id: b, is_bye: false });
  const bye = (a: string): KnockoutRow => ({ team_a_id: a, team_b_id: null, is_bye: true });
  return { stage: "qf", rows: [bye(t1), match(t4, t5), bye(t2), match(t3, t6)] };
}

export type StandingLike = {
  team_id: string;
  points: number;
  goal_difference: number;
  goals_for: number;
  wins?: number;
  draws?: number;
  losses?: number;
  tiebreak_draw?: number | null;
};

export type GroupMatchLike = {
  team_a_id: string | null;
  team_b_id: string | null;
  score_a: number | null;
  score_b: number | null;
  completed_at: string | null;
};

/** A stable number from a team id, used as the stored draw when the column does not exist yet. */
export function stableDrawValue(teamId: string): number {
  let h = 2166136261;
  for (let i = 0; i < teamId.length; i++) {
    h ^= teamId.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 1000003) / 1000003;
}

/**
 * Orders one group: points, goal difference, goals scored, then the head-to-head among the teams still level (mini table of the matches
 * they played against each other), then the stored draw. The first two are the qualifiers.
 */
export function rankGroup(members: readonly StandingLike[], matches: readonly GroupMatchLike[]): StandingLike[] {
  const key = (m: StandingLike) => `${m.points}|${m.goal_difference}|${m.goals_for}`;
  const sorted = [...members].sort((a, b) => b.points - a.points || b.goal_difference - a.goal_difference || b.goals_for - a.goals_for);
  const out: StandingLike[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && key(sorted[j]!) === key(sorted[i]!)) j++;
    const tied = sorted.slice(i, j);
    if (tied.length === 1) out.push(tied[0]!);
    else out.push(...breakTie(tied, matches));
    i = j;
  }
  return out;
}

function breakTie(tied: StandingLike[], matches: readonly GroupMatchLike[]): StandingLike[] {
  const ids = new Set(tied.map((t) => t.team_id));
  const h2h = new Map<string, number>(tied.map((t) => [t.team_id, 0]));
  for (const m of matches) {
    if (m.completed_at == null || m.team_a_id == null || m.team_b_id == null || m.score_a == null || m.score_b == null) continue;
    if (!ids.has(m.team_a_id) || !ids.has(m.team_b_id)) continue;
    if (m.score_a > m.score_b) h2h.set(m.team_a_id, h2h.get(m.team_a_id)! + 3);
    else if (m.score_b > m.score_a) h2h.set(m.team_b_id, h2h.get(m.team_b_id)! + 3);
    else {
      h2h.set(m.team_a_id, h2h.get(m.team_a_id)! + 1);
      h2h.set(m.team_b_id, h2h.get(m.team_b_id)! + 1);
    }
  }
  const draw = (t: StandingLike) => (t.tiebreak_draw != null && Number.isFinite(Number(t.tiebreak_draw)) ? Number(t.tiebreak_draw) : stableDrawValue(t.team_id));
  return [...tied].sort((a, b) => h2h.get(b.team_id)! - h2h.get(a.team_id)! || draw(b) - draw(a) || a.team_id.localeCompare(b.team_id));
}

export function strengthOf(m: StandingLike): Qualifier["strength"] {
  const played = (m.wins ?? 0) + (m.draws ?? 0) + (m.losses ?? 0);
  const n = played > 0 ? played : 1;
  const draw = m.tiebreak_draw != null && Number.isFinite(Number(m.tiebreak_draw)) ? Number(m.tiebreak_draw) : stableDrawValue(m.team_id);
  return [m.points / n, m.goal_difference / n, m.goals_for / n, draw];
}
