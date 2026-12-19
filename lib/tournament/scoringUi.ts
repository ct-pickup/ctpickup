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
  /** When the match is scheduled to start (an imported schedule sets it). */
  scheduled_at?: string | null;
  /** The field it is played on (an imported schedule sets it, once its column exists). */
  field_number?: number | null;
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

/** "10:00 AM" in Eastern, the clock the admin and the players use. Empty text for a missing or unreadable time. */
export function easternClock(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" }).format(d);
}

/** "10:00 AM · Field 2" for a scheduled match, "" when it has neither. */
export function matchPlace(m: Pick<AdminMatch, "scheduled_at" | "field_number">): string {
  return [easternClock(m.scheduled_at), m.field_number ? `Field ${m.field_number}` : ""].filter(Boolean).join(" · ");
}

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
    // A match with a field goes by field inside its round (a slot): an imported schedule reads in time order, field 1 first.
    const inPlayOrder = (a: AdminMatch, b: AdminMatch) => (a.field_number ?? 99) - (b.field_number ?? 99) || a.match_number - b.match_number;
    out.push({
      key: `group:${name}`,
      title: name ? `Group ${name}` : "Group matches",
      rounds: [...byRound]
        .sort((a, b) => a[0] - b[0])
        .map(([r, list]) => {
          const time = easternClock(list.find((m) => m.scheduled_at)?.scheduled_at);
          const label = r > 0 ? (time ? `Slot ${r} · ${time}` : `Round ${r}`) : "Matches";
          return { label, matches: list.sort(inPlayOrder) };
        }),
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

export type NextUp = { group: string; unscored: number; next: AdminMatch | null };
export type FieldPlan = {
  /** Matches still to score, everywhere (byes and matches waiting for teams are not counted). */
  unscoredTotal: number;
  /** Matches being played right now. */
  live: AdminMatch[];
  /** Per group: how many are left and the next match in play order. */
  perGroup: NextUp[];
  /** Up to `fields` matches that can start now: no team is in a live match or picked twice. */
  startNow: AdminMatch[];
};

const playable = (m: AdminMatch) => !m.is_bye && !!m.team_a_id && !!m.team_b_id;

/**
 * For running several fields at once: what is left, which match is next in each group, and which matches can start right now without
 * a team being on two fields. Read-only; it never changes a match. Play order is round then match number, as on the page.
 */
export function fieldPlan(matches: readonly AdminMatch[], fields = 4): FieldPlan {
  const open = matches.filter((m) => playable(m) && !m.completed_at);
  const order = (a: AdminMatch, b: AdminMatch) => (a.round_number ?? 0) - (b.round_number ?? 0) || a.match_number - b.match_number;
  const live = open.filter((m) => m.started_at).sort(order);
  const waiting = open.filter((m) => !m.started_at).sort(order);
  const busyTeams = new Set<string>();
  for (const m of live) {
    busyTeams.add(m.team_a_id!);
    busyTeams.add(m.team_b_id!);
  }
  const startNow: AdminMatch[] = [];
  for (const m of waiting) {
    if (startNow.length + live.length >= fields) break;
    if (busyTeams.has(m.team_a_id!) || busyTeams.has(m.team_b_id!)) continue;
    startNow.push(m);
    busyTeams.add(m.team_a_id!);
    busyTeams.add(m.team_b_id!);
  }
  const names = [...new Set(matches.filter((m) => m.stage === "group").map((m) => m.group_name ?? ""))].sort();
  const perGroup = names.map((g) => {
    const mine = open.filter((m) => m.stage === "group" && (m.group_name ?? "") === g);
    return { group: g, unscored: mine.length, next: mine.filter((m) => !m.started_at).sort(order)[0] ?? null };
  });
  return { unscoredTotal: open.length, live, perGroup, startNow };
}
