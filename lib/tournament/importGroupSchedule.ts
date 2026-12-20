import type { SupabaseClient } from "@supabase/supabase-js";
import { DateTime } from "luxon";
import { notifyBracketLive } from "@/lib/tournament/bracketLivePush";
import { CONFIRM_REQUIRED_CODE, groupsNeedConfirm, loadWipeSummary, type WipeSummary } from "@/lib/tournament/generateGuard";
import { loadTournamentFormat } from "@/lib/tournament/formatSettings";
import { planGroupSchedule, type ImportedMatch, type ScheduleReport } from "@/lib/tournament/groupSchedule";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { recalculateOutdoorGroupStandings } from "@/lib/tournament/recalculateOutdoorGroupStandings";
import { forgetMatchRecords } from "@/lib/tournament/ratedTournament";
import { tournamentTimeToUtcIso } from "@/lib/tournament/tournamentTime";
import { MAX_TOURNAMENT_TEAMS, MIN_TOURNAMENT_TEAMS } from "@/lib/tournament/tournamentFormat";

/**
 * Admin only. Replaces the tournament's group stage with a hand-made schedule: ONE table ("Group A") with every approved team, and the
 * matches exactly as listed (time, field, team A, team B). It is refused whole when anything in the text is wrong, and it asks the same
 * confirm_wipe Generate Groups asks before it deletes anything that exists.
 *
 * Stored per match: stage 'group', group_name 'A', match_number (time, then field), round_number (the time slot, from 1), field_number, and
 * scheduled_at (the listed time, Eastern, on the tournament's date). round_number and field_number need the columns of migrations
 * 20261206000000 and 20261220000000; without them the match is saved without that value and the reply says so.
 */

export const IMPORT_AUDIT_ACTION = "tournament_group_schedule_import";
export const IMPORT_GROUP_NAME = "A";

export type ImportInput = {
  actorId: string;
  tournamentId: string;
  text: unknown;
  /** YYYY-MM-DD, Eastern. Default: the tournament's start date. */
  date?: unknown;
  confirmWipe?: boolean;
  /** Check and report only. Writes nothing. */
  dryRun?: boolean;
  /** Also send the "Bracket is live" notification. Default false. */
  notify?: boolean;
};

export type ImportData = {
  dry_run: boolean;
  date: string;
  report: ScheduleReport;
  will_replace: Pick<WipeSummary, "total_matches" | "scored_matches" | "groups" | "knockout_matches">;
  /** false when a column is missing: that value was not saved. */
  field_numbers_saved?: boolean;
  slots_saved?: boolean;
  notified?: number;
};

export type ImportOutcome =
  | { ok: true; data: ImportData }
  | { ok: false; status: number; code: string; error: string; report?: ScheduleReport; wipe?: WipeSummary };

const fail = (status: number, code: string, error: string, extra: { report?: ScheduleReport; wipe?: WipeSummary } = {}): ImportOutcome => ({ ok: false, status, code, error, ...extra });

export function importWipeMessage(s: WipeSummary): string {
  const lead = s.scored_matches > 0 ? `This deletes ${s.scored_matches === 1 ? "1 scored match" : `${s.scored_matches} scored matches`} and cannot be undone.` : `This deletes the ${s.total_matches === 1 ? "1 existing match" : `${s.total_matches} existing matches`} and cannot be undone. Nothing has a score yet.`;
  return `${lead} Every match, the group tables and any knockout matches are removed and replaced by the schedule you pasted.`;
}

/** The same rows without one column, for a database that does not have it yet. */
function without(rows: readonly Record<string, unknown>[], column: string): Record<string, unknown>[] {
  return rows.map((r) => {
    const copy = { ...r };
    delete copy[column];
    return copy;
  });
}

async function isAdmin(admin: SupabaseClient, id: string): Promise<boolean> {
  if (!id) return false;
  const { data } = await admin.from("profiles").select("is_admin").eq("id", id).maybeSingle();
  return (data as { is_admin?: boolean } | null)?.is_admin === true;
}

/** The date the times are on: the one given, else the tournament's start date in Eastern. */
export function scheduleDate(given: unknown, startAt: unknown): string | null {
  const g = typeof given === "string" ? given.trim() : "";
  if (g) {
    const d = DateTime.fromFormat(g, "yyyy-MM-dd", { zone: "America/New_York" });
    return d.isValid ? d.toFormat("yyyy-MM-dd") : null;
  }
  if (typeof startAt !== "string" || !startAt) return null;
  const d = DateTime.fromISO(startAt, { setZone: true });
  return d.isValid ? d.setZone("America/New_York").toFormat("yyyy-MM-dd") : null;
}

export async function importGroupSchedule(admin: SupabaseClient, input: ImportInput): Promise<ImportOutcome> {
  if (!(await isAdmin(admin, input.actorId))) return fail(403, "forbidden", "Only an admin can import a schedule.");
  const tournamentId = String(input.tournamentId || "").trim();
  if (!tournamentId) return fail(400, "missing_tournament_id", "Missing tournament.");

  const t = await admin.from("tournaments").select("id,start_at").eq("id", tournamentId).maybeSingle();
  if (t.error) return fail(500, "lookup_failed", t.error.message);
  if (!t.data) return fail(404, "tournament_not_found", "Tournament not found.");
  const date = scheduleDate(input.date, (t.data as { start_at?: unknown }).start_at);
  if (!date) return fail(400, "no_date", "The tournament has no start date. Set its start time first, or give the date of play (YYYY-MM-DD).");

  const teamsRes = await admin.from("tournament_captains").select("id,team_name").eq("tournament_id", tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);
  if (teamsRes.error) return fail(500, "lookup_failed", teamsRes.error.message);
  const teams = ((teamsRes.data ?? []) as { id: string; team_name: string | null }[]).map((c) => ({ id: String(c.id), name: String(c.team_name ?? "").trim() || "Team" }));

  const fmt = await loadTournamentFormat(admin, tournamentId);
  if (!fmt.ok) return fail(500, "lookup_failed", fmt.error);
  const maxAllowed = Math.min(MAX_TOURNAMENT_TEAMS, fmt.settings.maxTeams);
  if (teams.length < MIN_TOURNAMENT_TEAMS || teams.length > maxAllowed) {
    return fail(400, "team_count_out_of_range", `Need ${MIN_TOURNAMENT_TEAMS}-${maxAllowed} paid teams, got ${teams.length}`);
  }

  const report = planGroupSchedule(String(input.text ?? ""), teams);
  if (!report.ok) {
    const first = report.problems[0] ?? "The schedule could not be read.";
    return fail(400, "schedule_invalid", `${first}${report.problems.length + report.more_problems > 1 ? ` (${report.problems.length + report.more_problems} problems in all.)` : ""}`, { report });
  }

  const wipe = await loadWipeSummary(admin, tournamentId);
  const willReplace = { total_matches: wipe.total_matches, scored_matches: wipe.scored_matches, groups: wipe.groups, knockout_matches: wipe.knockout_matches };
  if (input.dryRun) return { ok: true, data: { dry_run: true, date, report, will_replace: willReplace } };

  if (groupsNeedConfirm(wipe) && input.confirmWipe !== true) {
    return fail(409, CONFIRM_REQUIRED_CODE, importWipeMessage(wipe), { wipe });
  }

  const startsAt = new Map<string, string | null>();
  for (const m of report.matches) if (!startsAt.has(m.time)) startsAt.set(m.time, tournamentTimeToUtcIso(`${date}T${m.time}`));
  if ([...startsAt.values()].some((v) => !v)) return fail(400, "bad_time", "A time in the schedule could not be read for that date.", { report });

  // Wipe, exactly as Generate Groups does (a rated tournament takes its rating effect back out first).
  {
    const { data: old } = await admin.from("tournament_matches").select("id").eq("tournament_id", tournamentId);
    await forgetMatchRecords(admin, tournamentId, ((old ?? []) as { id: string }[]).map((m) => String(m.id)));
  }
  await admin.from("tournament_matches").delete().eq("tournament_id", tournamentId);
  await admin.from("tournament_group_members").delete().eq("tournament_id", tournamentId);
  await admin.from("tournament_groups").delete().eq("tournament_id", tournamentId);

  const grp = await admin.from("tournament_groups").insert({ tournament_id: tournamentId, group_name: IMPORT_GROUP_NAME }).select("id").single();
  if (grp.error) return fail(500, "save_failed", grp.error.message);
  const groupId = (grp.data as { id: string }).id;

  const memberRows = teams.map((tm) => ({ group_id: groupId, tournament_id: tournamentId, team_id: tm.id, tiebreak_draw: Math.random() }));
  for (const rows of [memberRows, without(memberRows, "tiebreak_draw")]) {
    const ins = await admin.from("tournament_group_members").insert(rows);
    if (!ins.error) break;
    if (!isMissingColumn(ins.error) || rows !== memberRows) return fail(500, "save_failed", ins.error.message);
  }

  const rowOf = (m: ImportedMatch) => ({
    tournament_id: tournamentId,
    stage: "group",
    group_name: IMPORT_GROUP_NAME,
    match_number: m.match_number,
    team_a_id: m.team_a_id,
    team_b_id: m.team_b_id,
    scheduled_at: startsAt.get(m.time) ?? null,
    round_number: m.slot,
    field_number: m.field,
  });
  const full = report.matches.map(rowOf);
  const noField = without(full, "field_number");
  const noSlot = without(noField, "round_number");
  let fieldsSaved = true;
  let slotsSaved = true;
  let inserted = false;
  for (const [i, rows] of [full, noField, noSlot].entries()) {
    const ins = await admin.from("tournament_matches").insert(rows);
    if (!ins.error) {
      inserted = true;
      fieldsSaved = i === 0;
      slotsSaved = i <= 1;
      break;
    }
    if (!isMissingColumn(ins.error)) return fail(500, "save_failed", ins.error.message);
  }
  if (!inserted) return fail(500, "save_failed", "The matches could not be saved.");

  const recap = await recalculateOutdoorGroupStandings(admin, tournamentId);
  if (!recap.ok) return fail(500, "save_failed", recap.error);

  try {
    await admin.from("admin_audit_log").insert({
      actor_id: input.actorId,
      action: IMPORT_AUDIT_ACTION,
      detail: { tournament_id: tournamentId, at: new Date().toISOString(), date, matches: report.matches.length, teams: teams.length, slots: report.summary?.slots ?? null, replaced: willReplace, field_numbers_saved: fieldsSaved },
    });
  } catch {
    /* the schedule is saved; a missing log line must not undo it */
  }

  const notified = input.notify === true ? await notifyBracketLive(admin, tournamentId, teams.map((tm) => tm.id)) : 0;
  return { ok: true, data: { dry_run: false, date, report, will_replace: willReplace, field_numbers_saved: fieldsSaved, slots_saved: slotsSaved, notified } };
}
