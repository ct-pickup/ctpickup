import { MAX_SCORE } from "@/lib/tournament/bracketLogic";
import type { GoalInput } from "@/lib/tournament/logScore";

/**
 * Pure rules for the team score reports (no database, no network), so they can be tested one by one.
 *
 * A report is what ONE team says about ONE group match: its own score, the other team's score, and who scored for ITS side. A team never
 * names the other team's players (it cannot see them). The two reports are compared by the score alone, in the match's own order
 * (team A, team B); each team's scorers must add up to that team's own score before it can send.
 */

/** A group slot lasts this long on the schedule (games are 9 minutes, a new slot starts every 10). After it, a missing report is chased. */
export const REPORT_SLOT_MINUTES = 10;

export type ReportGoal = {
  /** Opaque id of a player on the reporting team's roster (never a user id); null for "Own goal / other". */
  key: string | null;
  /** The name shown on the report page, kept so the record still reads if the roster changes later. */
  name: string;
  /** "Own goal / other": counts for the score, belongs to no listed player. */
  other: boolean;
};

export type ReportInput = { match_id?: unknown; own_score?: unknown; opp_score?: unknown; goals?: unknown; client_seq?: unknown };

export type CleanReport = { own: number; opp: number; goals: ReportGoal[]; clientSeq: number };

export type ReportCheck = { ok: true; report: CleanReport } | { ok: false; code: string; error: string };

const wholeScore = (v: unknown): number | null => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= MAX_SCORE ? n : null;
};

/** The plain-words problem with the scorers, or null when they add up. Used by the page (to disable Submit) and by the server. */
export function scorerProblem(ownScore: number | null, goalCount: number): string | null {
  if (ownScore === null) return null;
  if (goalCount === ownScore) return null;
  const goals = (n: number) => `${n} ${n === 1 ? "goal" : "goals"}`;
  if (goalCount < ownScore) {
    const missing = ownScore - goalCount;
    return `Your team scored ${goals(ownScore)} but only ${goalCount} ${goalCount === 1 ? "scorer is" : "scorers are"} picked. Tap a name for ${missing === 1 ? "the last goal" : `each of the other ${missing}`}, or tap "Own goal / other".`;
  }
  const extra = goalCount - ownScore;
  return `Your team scored ${goals(ownScore)} but ${goalCount} scorers are picked. Remove ${extra === 1 ? "one" : extra}.`;
}

/** Checks what a phone sent. `rosterKeys` maps the opaque key of each player on THIS team to the name shown for them. */
export function checkReport(input: ReportInput, rosterKeys: ReadonlyMap<string, string>): ReportCheck {
  const own = wholeScore(input.own_score);
  const opp = wholeScore(input.opp_score);
  if (own === null || opp === null) {
    return { ok: false, code: "bad_score", error: `Enter a whole number from 0 to ${MAX_SCORE} for each team.` };
  }
  const raw = Array.isArray(input.goals) ? input.goals : null;
  if (!raw) return { ok: false, code: "bad_goals", error: "The list of scorers was not understood. Try again." };
  if (raw.length > MAX_SCORE) return { ok: false, code: "bad_goals", error: "Too many scorers." };
  const goals: ReportGoal[] = [];
  for (const g of raw) {
    const item = (g ?? {}) as { key?: unknown; other?: unknown };
    if (item.other === true) {
      goals.push({ key: null, name: "Own goal / other", other: true });
      continue;
    }
    const key = typeof item.key === "string" ? item.key : "";
    const name = rosterKeys.get(key);
    if (!name) return { ok: false, code: "unknown_scorer", error: "One of the scorers is not on your team's roster. Reload the page and try again." };
    goals.push({ key, name, other: false });
  }
  const problem = scorerProblem(own, goals.length);
  if (problem) return { ok: false, code: "scorers_do_not_add_up", error: problem };
  const seqRaw = input.client_seq;
  const seq = typeof seqRaw === "number" && Number.isFinite(seqRaw) && seqRaw >= 0 ? Math.floor(seqRaw) : 0;
  return { ok: true, report: { own, opp, goals, clientSeq: seq } };
}

/** The reporting team's own and the other team's score, put in the match's order (team A, team B). */
export function orientScores(isTeamA: boolean, own: number, opp: number): { score_a: number; score_b: number } {
  return isTeamA ? { score_a: own, score_b: opp } : { score_a: opp, score_b: own };
}

/** The same two numbers seen from one team: its own score first. */
export function teamView(isTeamA: boolean, score_a: number, score_b: number): { own: number; opp: number } {
  return isTeamA ? { own: score_a, opp: score_b } : { own: score_b, opp: score_a };
}

export type ScoreReportRow = { captain_id: string; score_a: number; score_b: number; goals: ReportGoal[] };

export type ReportsState = "none" | "one" | "agree" | "differ";

/** What two (or fewer) reports amount to. */
export function reportsState(reports: readonly ScoreReportRow[], teamAId: string, teamBId: string): ReportsState {
  const a = reports.find((r) => r.captain_id === teamAId);
  const b = reports.find((r) => r.captain_id === teamBId);
  if (!a && !b) return "none";
  if (!a || !b) return "one";
  return a.score_a === b.score_a && a.score_b === b.score_b ? "agree" : "differ";
}

/**
 * The goals to save as official for a result of `officialA` to `officialB`: each team's own scorers, but only when that team's report
 * says the same score for itself as the official one, so the scorers always add up. "Own goal / other" entries count in the score and
 * create no scorer row (there is no player to name, and a made-up name must never reach the top-scorers list).
 */
export function officialGoals(
  reports: readonly ScoreReportRow[],
  teamAId: string,
  teamBId: string,
  officialA: number,
  officialB: number,
): GoalInput[] {
  const out: GoalInput[] = [];
  for (const [teamId, isA] of [[teamAId, true], [teamBId, false]] as const) {
    const r = reports.find((x) => x.captain_id === teamId);
    if (!r) continue;
    const mine = isA ? r.score_a : r.score_b;
    const official = isA ? officialA : officialB;
    if (mine !== official) continue;
    for (const g of r.goals) {
      if (g.other || !g.name.trim()) continue;
      out.push({ team_id: teamId, scorer_name: g.name.trim(), minute: null, is_own_goal: false });
    }
  }
  return out;
}

type Timed = { id: string; scheduled_at: string | null; completed_at: string | null; match_number: number };

const startOf = (m: Timed): number | null => {
  if (!m.scheduled_at) return null;
  const t = new Date(m.scheduled_at).getTime();
  return Number.isNaN(t) ? null : t;
};

/** True once the match's slot is over. A match with no scheduled time never counts as over. */
export function slotHasEnded(m: { scheduled_at: string | null }, nowMs: number): boolean {
  const t = startOf({ id: "", scheduled_at: m.scheduled_at, completed_at: null, match_number: 0 });
  return t !== null && nowMs >= t + REPORT_SLOT_MINUTES * 60_000;
}

/**
 * The match to show first: the one whose slot is on now, or the most recent slot that has started and is not confirmed yet (just
 * finished, nothing official). If nothing has started, the next one coming up. If everything is confirmed, the last one.
 */
export function pickCurrentMatch(matches: readonly Timed[], nowMs: number): string | null {
  if (!matches.length) return null;
  const order = [...matches].sort((a, b) => (startOf(a) ?? Infinity) - (startOf(b) ?? Infinity) || a.match_number - b.match_number);
  const started = order.filter((m) => !m.completed_at && (startOf(m) ?? Infinity) <= nowMs);
  if (started.length) return started[started.length - 1]!.id;
  const upcoming = order.find((m) => !m.completed_at);
  if (upcoming) return upcoming.id;
  return order[order.length - 1]!.id;
}
