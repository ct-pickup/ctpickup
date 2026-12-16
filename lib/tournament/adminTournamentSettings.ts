import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { OVERRIDE_AUDIT_ACTION, loadTournamentTravel, travelRangeInputToColumn, type TravelRange } from "@/lib/tournament/travelRange";
import { tournamentTimeToUtcIso } from "@/lib/tournament/tournamentTime";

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
