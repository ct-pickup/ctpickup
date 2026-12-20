import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { OVERRIDE_AUDIT_ACTION, loadTournamentTravel, travelRangeInputToColumn, type TravelRange } from "@/lib/tournament/travelRange";
import { tournamentTimeToUtcIso } from "@/lib/tournament/tournamentTime";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { CONFIRM_REQUIRED_CODE, groupsNeedConfirm, groupsWipeMessage, loadWipeSummary } from "@/lib/tournament/generateGuard";
import { loadTournamentFormat, type TournamentFormatSettings } from "@/lib/tournament/formatSettings";
import { TIEBREAK_DESCRIPTION, TIEBREAK_LABEL, TIEBREAK_RULES, type TiebreakRule } from "@/lib/tournament/tiebreak";
import { loadTiebreakRule } from "@/lib/tournament/tiebreakSetting";
import {
  MAX_TOURNAMENT_TEAMS,
  MIN_TOURNAMENT_TEAMS,
  defaultGroupSizes,
  groupLayoutText,
  parseGroupLayout,
  parseMeetings,
  planFormat,
  validateGroupSizes,
  type FormatPlan,
} from "@/lib/tournament/tournamentFormat";

/**
 * Admin-only tournament settings behind the web admin screen and /api/admin/tournaments:
 *   - the travel range for invites and join requests
 *   - a per-player override of that range
 *   - correcting a start time or registration deadline
 * Every function re-checks that the actor is an admin on the server and writes one admin_audit_log line saying who and why.
 */

export type SettingsOutcome<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; status: number; error: string; code: string };

const fail = (status: number, code: string, error: string): { ok: false; status: number; error: string; code: string } => ({ ok: false, status, code, error });

export async function actorIsAdmin(admin: SupabaseClient, actorId: string | null | undefined): Promise<boolean> {
  if (!actorId) return false;
  const { data } = await admin.from("profiles").select("is_admin").eq("id", actorId).maybeSingle();
  return (data as { is_admin?: boolean } | null)?.is_admin === true;
}

async function audit(admin: SupabaseClient, actorId: string, action: string, detail: Record<string, unknown>): Promise<boolean> {
  try {
    const { error } = await admin.from("admin_audit_log").insert({ actor_id: actorId, action, detail });
    return !error;
  } catch {
    return false;
  }
}

const NOT_ADMIN = fail(403, "forbidden", "Only an admin can change this.");

export async function setTravelRange(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; anyone?: unknown; minutes?: unknown; reset?: unknown },
): Promise<SettingsOutcome<{ range: TravelRange }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.tournamentId) return fail(400, "missing_tournament_id", "Missing tournament.");
  const value = travelRangeInputToColumn(input);
  if (value === undefined) return fail(400, "invalid_range", "Enter a travel range between 15 and 300 minutes, or choose anyone can be invited.");

  const before = await loadTournamentTravel(admin, input.tournamentId);
  if (!before.ok) return fail(500, "lookup_failed", before.error);
  if (!before.info.found) return fail(404, "tournament_not_found", "Tournament not found.");

  const { error } = await admin.from("tournaments").update({ invite_max_drive_minutes: value }).eq("id", input.tournamentId);
  if (error) {
    if (isMissingColumn(error)) {
      return fail(503, "needs_migration", "This needs the database update 20261205000000_tournament_invite_travel_range.sql first. Until then every tournament uses the 90 minute default.");
    }
    return fail(500, "save_failed", error.message);
  }
  await audit(admin, input.actorId, "tournament_travel_range_set", {
    tournament_id: input.tournamentId,
    from_minutes: before.info.range.limitMinutes,
    to: value === null ? "default" : value === 0 ? "anyone" : value,
  });
  const after = await loadTournamentTravel(admin, input.tournamentId);
  return { ok: true, data: { range: after.ok ? after.info.range : before.info.range } };
}

export async function setRangeOverride(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; captainId: string; userId: string; reason: string; allow?: boolean },
): Promise<SettingsOutcome<{ allow: boolean }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  const reason = String(input.reason ?? "").trim().slice(0, 300);
  if (!input.tournamentId || !input.captainId || !input.userId) return fail(400, "missing_fields", "Choose a team and a player.");
  if (reason.length < 3) return fail(400, "reason_required", "Write a short reason. It is saved in the audit log.");

  const cap = await admin.from("tournament_captains").select("id,tournament_id,team_name").eq("id", input.captainId).maybeSingle();
  if (cap.error) return fail(500, "lookup_failed", cap.error.message);
  const capRow = cap.data as { id: string; tournament_id: string; team_name: string | null } | null;
  if (!capRow || String(capRow.tournament_id) !== input.tournamentId) return fail(404, "invalid_team", "That team is not part of this tournament.");
  const prof = await admin.from("profiles").select("id").eq("id", input.userId).maybeSingle();
  if (!prof.data) return fail(404, "player_not_found", "We could not find that player.");

  const allow = input.allow !== false;
  const logged = await audit(admin, input.actorId, OVERRIDE_AUDIT_ACTION, {
    tournament_id: input.tournamentId,
    captain_id: input.captainId,
    team_name: capRow.team_name,
    user_id: input.userId,
    allow,
    reason,
  });
  // The audit line IS the override (there is no other table), so a failed write must not look like success.
  if (!logged) return fail(500, "save_failed", "Could not save the exception. Nothing was changed.");
  return { ok: true, data: { allow } };
}

export async function setTournamentTimes(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; startAt?: unknown; registrationDeadline?: unknown },
): Promise<SettingsOutcome<{ start_at?: string; registration_deadline?: string }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.tournamentId) return fail(400, "missing_tournament_id", "Missing tournament.");
  const patch: Record<string, string> = {};
  if (input.startAt !== undefined && String(input.startAt ?? "").trim() !== "") {
    const iso = tournamentTimeToUtcIso(input.startAt);
    if (!iso) return fail(400, "invalid_start", "That start time is not a valid date and time.");
    patch.start_at = iso;
  }
  if (input.registrationDeadline !== undefined && String(input.registrationDeadline ?? "").trim() !== "") {
    const iso = tournamentTimeToUtcIso(input.registrationDeadline);
    if (!iso) return fail(400, "invalid_deadline", "That registration deadline is not a valid date and time.");
    patch.registration_deadline = iso;
  }
  if (!Object.keys(patch).length) return fail(400, "nothing_to_change", "Enter a start time or a registration deadline.");

  const cur = await admin.from("tournaments").select("id,start_at,registration_deadline,canceled_at").eq("id", input.tournamentId).maybeSingle();
  if (cur.error) return fail(500, "lookup_failed", cur.error.message);
  const row = cur.data as { id: string; start_at?: string | null; registration_deadline?: string | null; canceled_at?: string | null } | null;
  if (!row) return fail(404, "tournament_not_found", "Tournament not found.");
  if (row.canceled_at) return fail(409, "tournament_canceled", "This tournament was canceled.");

  const { error } = await admin.from("tournaments").update(patch).eq("id", input.tournamentId);
  if (error) return fail(500, "save_failed", error.message);
  await audit(admin, input.actorId, "tournament_times_set", {
    tournament_id: input.tournamentId,
    start_at: { from: row.start_at ?? null, to: patch.start_at ?? row.start_at ?? null },
    registration_deadline: { from: row.registration_deadline ?? null, to: patch.registration_deadline ?? row.registration_deadline ?? null },
  });
  return { ok: true, data: patch };
}

// ---------------------------------------------------------------------------------------------------------------------------
// Size and group layout
// ---------------------------------------------------------------------------------------------------------------------------

export type FormatPreview = {
  teamCount: number;
  paidTeams: number;
  usingDefaultLayout: boolean;
  error: string | null;
  plan: FormatPlan | null;
};

/** What the current settings come to, for the admin screen and for the confirm step. teamCount defaults to the paid teams (or the maximum before 8 have paid). */
export async function previewTournamentFormat(
  admin: SupabaseClient,
  tournamentId: string,
  override?: { layout?: number[] | null; meetings?: 1 | 2; fields?: number; teamCount?: number },
): Promise<{ ok: true; settings: TournamentFormatSettings; preview: FormatPreview } | { ok: false; error: string }> {
  const s = await loadTournamentFormat(admin, tournamentId);
  if (!s.ok) return s;
  const caps = await admin.from("tournament_captains").select("id").eq("tournament_id", tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);
  const paid = caps.error ? 0 : (caps.data ?? []).length;
  const layout = override && "layout" in override ? override.layout ?? null : s.settings.groupLayout;
  const teamCount = override?.teamCount ?? (layout ? layout.reduce((a, b) => a + b, 0) : paid >= MIN_TOURNAMENT_TEAMS ? paid : s.settings.maxTeams);
  const sizes = layout ?? defaultGroupSizes(teamCount);
  const problem = sizes ? validateGroupSizes(sizes, teamCount) : `No group layout is defined for ${teamCount} teams.`;
  return {
    ok: true,
    settings: s.settings,
    preview: {
      teamCount,
      paidTeams: paid,
      usingDefaultLayout: !layout,
      error: problem,
      plan: sizes && !problem ? planFormat(sizes, override?.fields ?? s.settings.fieldsPerGroup, override?.meetings ?? s.settings.meetings) : null,
    },
  };
}

export type FormatInput = {
  actorId: string;
  tournamentId: string;
  maxTeams?: unknown;
  /** "7,7", [7,7], or "" / null to go back to the default for the team count. */
  groupLayout?: unknown;
  meetings?: unknown;
  fieldsPerGroup?: unknown;
  confirmWipe?: boolean;
};

/**
 * Admin only. Saves the number of teams and the group setup. Changing the group setup after groups were drawn needs confirm_wipe
 * (the next Generate Groups replaces everything), the same flow Generate Groups itself uses.
 */
export async function setTournamentFormat(admin: SupabaseClient, input: FormatInput): Promise<SettingsOutcome<{ settings: TournamentFormatSettings; preview: FormatPreview }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.tournamentId) return fail(400, "missing_tournament_id", "Missing tournament.");

  const cur = await loadTournamentFormat(admin, input.tournamentId);
  if (!cur.ok) return fail(500, "lookup_failed", cur.error);
  if (!cur.settings.found) return fail(404, "tournament_not_found", "Tournament not found.");

  const t = await admin.from("tournaments").select("official_threshold,target_teams").eq("id", input.tournamentId).maybeSingle();
  const tRow = (t.data ?? {}) as { official_threshold?: unknown; target_teams?: unknown };
  const caps = await admin.from("tournament_captains").select("id").eq("tournament_id", input.tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);
  const paid = caps.error ? 0 : (caps.data ?? []).length;

  const patch: Record<string, unknown> = {};
  let nextMax = cur.settings.maxTeams;
  if (input.maxTeams !== undefined && input.maxTeams !== null && input.maxTeams !== "") {
    const n = Number(input.maxTeams);
    if (!Number.isInteger(n) || n < MIN_TOURNAMENT_TEAMS || n > MAX_TOURNAMENT_TEAMS) {
      return fail(400, "invalid_max_teams", `The number of teams must be ${MIN_TOURNAMENT_TEAMS} to ${MAX_TOURNAMENT_TEAMS}.`);
    }
    if (n < paid) return fail(409, "below_paid_teams", `${paid} teams have already paid, so the maximum cannot be lower than ${paid}.`);
    if (Number(tRow.official_threshold) > n || Number(tRow.target_teams) > n) {
      return fail(409, "below_targets", "The maximum cannot be lower than the target or the number of teams needed for official status. Change those first.");
    }
    nextMax = n;
    patch.max_teams = n;
  }

  let nextLayout = cur.settings.groupLayout;
  let layoutChanged = false;
  if (input.groupLayout !== undefined) {
    const raw = input.groupLayout;
    const clearing = raw === null || (typeof raw === "string" && raw.trim() === "");
    if (clearing) {
      nextLayout = null;
    } else {
      const sizes = parseGroupLayout(raw);
      if (!sizes) return fail(400, "invalid_layout", "Write the group sizes as numbers separated by commas, for example 7,7.");
      const total = sizes.reduce((a, b) => a + b, 0);
      const problem = validateGroupSizes(sizes, total);
      if (problem) return fail(400, "invalid_layout", problem);
      if (total > nextMax) return fail(400, "invalid_layout", `The groups hold ${total} teams but the maximum is ${nextMax}. Raise the maximum first.`);
      nextLayout = sizes;
    }
    layoutChanged = JSON.stringify(nextLayout) !== JSON.stringify(cur.settings.groupLayout);
    patch.group_layout = nextLayout ? groupLayoutText(nextLayout) : null;
  }
  let meetingsChanged = false;
  if (input.meetings !== undefined && input.meetings !== null && input.meetings !== "") {
    if (![1, 2].includes(Number(input.meetings))) return fail(400, "invalid_meetings", "Each pair plays once or twice.");
    const m = parseMeetings(input.meetings);
    meetingsChanged = m !== cur.settings.meetings;
    patch.group_meetings = m;
  }
  let fieldsChanged = false;
  if (input.fieldsPerGroup !== undefined && input.fieldsPerGroup !== null && input.fieldsPerGroup !== "") {
    const f = Number(input.fieldsPerGroup);
    if (!Number.isInteger(f) || f < 1 || f > 8) return fail(400, "invalid_fields", "Fields per group must be 1 to 8.");
    fieldsChanged = f !== cur.settings.fieldsPerGroup;
    patch.group_fields = f;
  }
  if (!Object.keys(patch).length) return fail(400, "nothing_to_change", "Nothing to change.");

  // Once groups are drawn, a different layout, number of meetings or number of fields only takes effect by drawing again, which deletes every match.
  if ((layoutChanged || meetingsChanged || fieldsChanged) && input.confirmWipe !== true) {
    const wipe = await loadWipeSummary(admin, input.tournamentId);
    if (groupsNeedConfirm(wipe)) {
      return { ok: false, status: 409, code: CONFIRM_REQUIRED_CODE, error: `The groups are already drawn. This setting only applies the next time you press Generate Groups. ${groupsWipeMessage(wipe)} Confirm to save it.` };
    }
  }

  const { error } = await admin.from("tournaments").update(patch).eq("id", input.tournamentId);
  if (error) {
    const groupColumns = ["group_layout", "group_meetings", "group_fields"].some((c) => c in patch);
    if (isMissingColumn(error) && groupColumns) {
      return fail(503, "needs_migration", "This needs the database update 20261206000000_tournament_size_and_groups.sql first. Until then every tournament uses the default groups.");
    }
    return fail(500, "save_failed", error.message);
  }
  await audit(admin, input.actorId, "tournament_format_set", { tournament_id: input.tournamentId, from: { max_teams: cur.settings.maxTeams, group_layout: cur.settings.groupLayout, meetings: cur.settings.meetings, fields: cur.settings.fieldsPerGroup }, to: patch });

  const after = await previewTournamentFormat(admin, input.tournamentId);
  if (!after.ok) return fail(500, "lookup_failed", after.error);
  return { ok: true, data: { settings: after.settings, preview: after.preview } };
}

/**
 * Admin only. Saves how this tournament's group tables break ties (standard or frost_cup). It changes nothing that is already stored: the
 * table order shown and the next Generate Knockout use it. One audit line says who and what it was before.
 */
export async function setTiebreakRule(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; rule: unknown },
): Promise<SettingsOutcome<{ rule: TiebreakRule; label: string; description: string }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.tournamentId) return fail(400, "missing_tournament_id", "Missing tournament.");
  const wanted = String(input.rule ?? "").trim().toLowerCase();
  if (!(TIEBREAK_RULES as readonly string[]).includes(wanted)) return fail(400, "invalid_rule", "Choose Standard or Frost Cup.");
  const rule = wanted as TiebreakRule;

  const cur = await admin.from("tournaments").select("id").eq("id", input.tournamentId).maybeSingle();
  if (cur.error) return fail(500, "lookup_failed", cur.error.message);
  if (!cur.data) return fail(404, "tournament_not_found", "Tournament not found.");
  const before = await loadTiebreakRule(admin, input.tournamentId);

  const { error } = await admin.from("tournaments").update({ tiebreak_rule: rule }).eq("id", input.tournamentId);
  if (error) {
    if (isMissingColumn(error)) {
      return fail(503, "needs_migration", "This needs the database update 20261220000000_tournament_custom_schedule.sql first. Until then every tournament uses the standard tiebreakers.");
    }
    return fail(500, "save_failed", error.message);
  }
  await audit(admin, input.actorId, "tournament_tiebreak_rule_set", { tournament_id: input.tournamentId, from: before.rule, to: rule });
  return { ok: true, data: { rule, label: TIEBREAK_LABEL[rule], description: TIEBREAK_DESCRIPTION[rule] } };
}
