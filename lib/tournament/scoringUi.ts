import { isKnockoutStage, MAX_SCORE, STAGE_LABEL } from "@/lib/tournament/bracketLogic";

/**
 * Pure helpers for the web scoring page (app/admin/scoring). They only shape what the page shows and what it sends. The scoring itself,
 * the standings, the knockout advance, the rating, the hiding of the match records and the take-back are all done by the same server
 * route the phone's admin screen uses (POST /api/admin/tournaments/bracket), so there is one set of rules and nothing is repeated here.
 */

export type AdminMatch = {
  id: string;
  stage: string;
  group_name: string | null;
  match_number: number;
  round_number?: number | null;
  team_a_id: string | null;
  team_b_id: string | null;
  score_a: number | null;
  score_b: number | null;
  winner_id: string | null;
  is_bye: boolean | null;
  started_at?: string | null;
  completed_at: string | null;
};
export type AdminTeam = { id: string; team_name: string };
export type GoalDraft = { team_id: string; scorer_name: string; minute: string; is_own_goal: boolean };
export type ScoreDraft = { scoreA: string; scoreB: string; goals: GoalDraft[]; penaltyWinner: string | null };

export type Marker = "Final" | "Live" | "Not scored" | "Bye" | "Waiting for teams";

export function matchMarker(m: Pick<AdminMatch, "is_bye" | "completed_at" | "started_at" | "team_a_id" | "team_b_id">): Marker {
  if (m.is_bye) return "Bye";
  if (!m.team_a_id || !m.team_b_id) return "Waiting for teams";
  if (m.completed_at) return "Final";
  if (m.started_at) return "Live";
  return "Not scored";
}

export type Section = { key: string; title: string; rounds: { label: string; matches: AdminMatch[] }[] };

/** Group matches by group and round; knockout matches by stage. Order inside each is the order they are played. */
export function sectionsForScoring(matches: readonly AdminMatch[]): Section[] {
  const out: Section[] = [];
  const groups = new Map<string, AdminMatch[]>();
  for (const m of matches.filter((x) => x.stage === "group")) groups.set(m.group_name ?? "", [...(groups.get(m.group_name ?? "") ?? []), m]);
  for (const [name, ms] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    const byRound = new Map<number, AdminMatch[]>();
    for (const m of ms) byRound.set(m.round_number ?? 0, [...(byRound.get(m.round_number ?? 0) ?? []), m]);
    out.push({
      key: `group:${name}`,
      title: name ? `Group ${name}` : "Group matches",
      rounds: [...byRound].sort((a, b) => a[0] - b[0]).map(([r, list]) => ({ label: r > 0 ? `Round ${r}` : "Matches", matches: list.sort((a, b) => a.match_number - b.match_number) })),
    });
  }
  for (const stage of ["qf", "sf", "final"] as const) {
    const ms = matches.filter((m) => m.stage === stage).sort((a, b) => a.match_number - b.match_number);
    if (ms.length) out.push({ key: `ko:${stage}`, title: STAGE_LABEL[stage], rounds: [{ label: STAGE_LABEL[stage], matches: ms }] });
  }
  return out;
}

export const parseScore = (s: string): number | null => {
  const t = s.trim();
  if (!/^\d{1,2}$/.test(t)) return null;
  const n = Number(t);
  return n >= 0 && n <= MAX_SCORE ? n : null;
};

export function needsPenaltyWinner(stage: string, a: number | null, b: number | null): boolean {
  return isKnockoutStage(stage) && a !== null && b !== null && a === b;
}

/** The plain-words problem with a draft, or null when it can be saved. */
export function draftProblem(m: Pick<AdminMatch, "stage">, d: ScoreDraft): string | null {
  const a = parseScore(d.scoreA);
  const b = parseScore(d.scoreB);
  if (a === null || b === null) return `Enter a whole number from 0 to ${MAX_SCORE} for each team.`;
  if (needsPenaltyWinner(m.stage, a, b) && !d.penaltyWinner) return "A knockout match can't end level. Pick the team that won on penalties.";
  return null;
}

/** The exact body the phone sends for log_score (see mobile/app/(tabs)/admin/tournament-bracket.tsx). */
export function buildLogScoreBody(tournamentId: string, m: Pick<AdminMatch, "id" | "stage">, d: ScoreDraft, confirmReset: boolean): Record<string, unknown> {
  const a = parseScore(d.scoreA)!;
  const b = parseScore(d.scoreB)!;
  return {
    action: "log_score",
    tournament_id: tournamentId,
    match_id: m.id,
    score_a: a,
    score_b: b,
    goals: d.goals
      .filter((g) => g.scorer_name.trim())
      .map((g) => ({ team_id: g.team_id, scorer_name: g.scorer_name.trim(), minute: g.minute.trim() ? parseInt(g.minute, 10) : null, is_own_goal: g.is_own_goal })),
    ...(needsPenaltyWinner(m.stage, a, b) ? { winner_id: d.penaltyWinner } : {}),
    ...(confirmReset ? { confirm_reset: true } : {}),
  };
}

export function draftFromMatch(m: AdminMatch, goals: { team_id: string; scorer_name: string; minute: number | null; is_own_goal: boolean }[]): ScoreDraft {
  return {
    scoreA: m.score_a === null ? "" : String(m.score_a),
    scoreB: m.score_b === null ? "" : String(m.score_b),
    goals: goals.map((g) => ({ team_id: g.team_id, scorer_name: g.scorer_name, minute: g.minute === null ? "" : String(g.minute), is_own_goal: g.is_own_goal })),
    penaltyWinner: m.score_a !== null && m.score_a === m.score_b ? m.winner_id : null,
  };
}

/** What the server said, in words an organizer can act on. */
export function friendlyError(status: number, body: { error?: unknown; code?: unknown } | null): string {
  const msg = typeof body?.error === "string" ? body.error : "";
  if (status === 401) return "You are signed out. Sign in again, then press Save once more. Your numbers are still here.";
  if (status === 403) return "This account is not allowed to enter scores.";
  if (status === 0) return "No connection. Your numbers are still here. Check the signal and press Save again.";
  if (status >= 500) return `The server had a problem${msg ? `: ${msg}` : ""}. Your numbers are still here. Try again in a moment.`;
  return msg || "That did not save. Your numbers are still here.";
}
