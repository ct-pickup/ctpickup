import type { SupabaseClient } from "@supabase/supabase-js";
import { sendPushToUsers } from "@/lib/push/sendExpoPush";
import { logMatchScore, type GoalInput } from "@/lib/tournament/logScore";
import { forgetMatchRecords, rateScoredMatch } from "@/lib/tournament/ratedTournament";

/**
 * THE one way a match gets its official result. /admin/scoring (and the phone's admin screen) call it through the bracket route's
 * log_score action, and the team score reports call it when both teams agree or when the organizer accepts a report. So the score, the
 * goals, the standings, the knockout advance, the rating and the Match MVP push all behave the same whoever entered the result.
 *
 * `source` only changes who is named in the audit line: an organizer ("admin") or the two teams ("teams").
 */
export type OfficialScoreInput = {
  tournamentId: string;
  matchId: string;
  scoreA: unknown;
  scoreB: unknown;
  winnerId?: unknown;
  goals?: GoalInput[];
  confirmReset?: boolean;
  /** The signed-in organizer, or null when the teams' agreed reports are what is being saved. */
  actorId: string | null;
};

export type OfficialScoreOutcome =
  | {
      ok: true;
      winner_id: string | null;
      won_on_penalties: boolean;
      advanced: { created: number; updated: number; removed: number };
      warnings: string[];
      rating: Awaited<ReturnType<typeof rateScoredMatch>>;
      first_completion: boolean;
    }
  | { ok: false; status: number; code: string; error: string; affected?: string[] };

export async function recordOfficialScore(admin: SupabaseClient, input: OfficialScoreInput): Promise<OfficialScoreOutcome> {
  const { tournamentId, matchId } = input;

  // One action: score, winner, completed_at, group standings, and the winner moving into the next knockout match.
  const logged = await logMatchScore(admin, {
    tournament_id: tournamentId,
    match_id: matchId,
    score_a: input.scoreA,
    score_b: input.scoreB,
    winner_id: input.winnerId,
    goals: Array.isArray(input.goals) ? input.goals : [],
    confirm_reset: input.confirmReset === true,
    beforeApply: (ids) => forgetMatchRecords(admin, tournamentId, ids),
  });
  if (!logged.ok) return { ok: false, status: logged.status, code: logged.code, error: logged.error, affected: logged.affected };
  const match = logged.match;

  // The MVP vote push goes out once, when the match first gets a result, not on every edit.
  const teamAId = match.team_a_id as string | null;
  const teamBId = match.team_b_id as string | null;
  if (logged.first_completion && teamAId && teamBId && !match.is_bye) {
    const { data: capTeams } = await admin.from("tournament_captains").select("id, user_id, team_name").in("id", [teamAId, teamBId]);
    const teamAName = String((capTeams || []).find((c: { id: string }) => String(c.id) === String(teamAId))?.team_name ?? "Team A");
    const teamBName = String((capTeams || []).find((c: { id: string }) => String(c.id) === String(teamBId))?.team_name ?? "Team B");
    const captainUserIds = [
      ...new Set((capTeams || []).map((c: { user_id?: string | null }) => (typeof c.user_id === "string" ? c.user_id : "")).filter(Boolean)),
    ];
    const { data: rosterRows } = await admin.from("tournament_roster").select("user_id").in("captain_id", [teamAId, teamBId]).eq("status", "accepted");
    const rosterUserIds = [
      ...new Set((rosterRows || []).map((r: { user_id?: string | null }) => (typeof r.user_id === "string" ? r.user_id : "")).filter(Boolean)),
    ];
    const notifyUserIds = [...new Set([...captainUserIds, ...rosterUserIds])];
    if (notifyUserIds.length) {
      await sendPushToUsers(admin, notifyUserIds, {
        title: "Vote for Match MVP \u2B50",
        body: `Who stood out in ${teamAName} vs ${teamBName}? Vote now.`,
        data: { kind: "tournament_mvp_vote", match_id: String(matchId), tournament_id: String(tournamentId) },
      });
    }
  }

  // Rated tournaments and tournaments that count for the season: record the match and rate it. Nothing happens for any other
  // tournament. A rating problem never fails the score that was just saved. No push is sent for ratings.
  const rating = await rateScoredMatch(admin, { tournamentId, matchId, actorId: input.actorId });

  return {
    ok: true,
    winner_id: logged.winner_id,
    won_on_penalties: logged.won_on_penalties,
    advanced: logged.advanced,
    warnings: logged.warnings,
    rating,
    first_completion: logged.first_completion,
  };
}

/**
 * The audit line for a score the organizer typed in, so an edit that replaces what teams reported (or an earlier score) is on record.
 * Never throws and never blocks the save: it runs after the score is saved.
 */
export async function auditAdminScore(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; matchId: string; scoreA: unknown; scoreB: unknown; firstCompletion: boolean },
): Promise<void> {
  try {
    const reports = await admin.from("tournament_match_reports").select("id", { count: "exact", head: true }).eq("match_id", input.matchId);
    await admin.from("admin_audit_log").insert({
      actor_id: input.actorId,
      action: "tournament_score_entered",
      detail: {
        tournament_id: input.tournamentId,
        match_id: input.matchId,
        score_a: input.scoreA,
        score_b: input.scoreB,
        source: "admin",
        replaced_an_official_score: !input.firstCompletion,
        team_reports_on_file: reports.error ? 0 : (reports.count ?? 0),
        at: new Date().toISOString(),
      },
    });
  } catch {
    /* the score is saved; a missing log line must not undo it */
  }
}
