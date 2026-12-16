import type { SupabaseClient } from "@supabase/supabase-js";
import { profileMatchesRunServiceRegion } from "@/lib/pickup/venueServiceRegion";
import { googleDriveMinutesFromZipsToDestination, resolveDriveTimeDestination, type DriveMinutesCache } from "@/lib/venueDistance";
import { normalizeUsZipDigits } from "@/lib/zipRegion";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { TOURNAMENT_MAX_DRIVE_MINUTES } from "@/lib/tournament/tournamentDriveProximity";

/**
 * One travel-range rule for a tournament, used by BOTH roster invites and join requests.
 *
 * The range is `tournaments.invite_max_drive_minutes` (added by migration 20261205000000, optional):
 *   - column missing or empty -> the default, 90 minutes (TOURNAMENT_MAX_DRIVE_MINUTES)
 *   - 0                       -> no limit: anyone can be invited or ask to join
 *   - 15..300                 -> that many minutes
 * An admin can also allow one named player onto one named team despite the range (an "override"). It is kept in
 * admin_audit_log (who, why), so no extra table is needed.
 */

export const MIN_TRAVEL_RANGE_MINUTES = 15;
export const MAX_TRAVEL_RANGE_MINUTES = 300;
export const OVERRIDE_AUDIT_ACTION = "tournament_range_override";

export type TravelRange = {
  /** null = no limit ("anyone can be invited"). */
  limitMinutes: number | null;
  /** True when the tournament has no saved setting (or the column does not exist) and the default applies. */
  isDefault: boolean;
  columnMissing: boolean;
};

export type TournamentTravelInfo = {
  found: boolean;
  venue: string | null;
  serviceRegion: string | null;
  venueZipCode: string | null;
  range: TravelRange;
};

/** Turn the raw column value into a rule. Anything unreadable falls back to the default. */
export function parseTravelRange(raw: unknown, columnMissing = false): TravelRange {
  if (raw == null || raw === "") return { limitMinutes: TOURNAMENT_MAX_DRIVE_MINUTES, isDefault: true, columnMissing };
  const n = Number(raw);
  if (!Number.isFinite(n)) return { limitMinutes: TOURNAMENT_MAX_DRIVE_MINUTES, isDefault: true, columnMissing };
  if (n <= 0) return { limitMinutes: null, isDefault: false, columnMissing };
  const clamped = Math.min(MAX_TRAVEL_RANGE_MINUTES, Math.max(MIN_TRAVEL_RANGE_MINUTES, Math.round(n)));
  return { limitMinutes: clamped, isDefault: false, columnMissing };
}

/** Admin input -> value to store. Returns undefined when the input is not a valid choice. */
export function travelRangeInputToColumn(input: { anyone?: unknown; minutes?: unknown; reset?: unknown }): number | null | undefined {
  if (input.reset === true) return null; // back to the default
  if (input.anyone === true) return 0;
  const n = Number(input.minutes);
  if (!Number.isFinite(n)) return undefined;
  const r = Math.round(n);
  if (r < MIN_TRAVEL_RANGE_MINUTES || r > MAX_TRAVEL_RANGE_MINUTES) return undefined;
  return r;
}

export async function loadTournamentTravel(admin: SupabaseClient, tournamentId: string): Promise<{ ok: true; info: TournamentTravelInfo } | { ok: false; error: string }> {
  let columnMissing = false;
  let r = await admin
    .from("tournaments")
    .select("venue,service_region,venue_zip_code,invite_max_drive_minutes")
    .eq("id", tournamentId)
    .maybeSingle();
  if (r.error && isMissingColumn(r.error)) {
    columnMissing = true;
    r = await admin.from("tournaments").select("venue,service_region,venue_zip_code").eq("id", tournamentId).maybeSingle();
  }
  if (r.error) return { ok: false, error: r.error.message };
  const row = r.data as { venue?: string | null; service_region?: string | null; venue_zip_code?: string | null; invite_max_drive_minutes?: unknown } | null;
  if (!row) {
    return { ok: true, info: { found: false, venue: null, serviceRegion: null, venueZipCode: null, range: parseTravelRange(null, columnMissing) } };
  }
  return {
    ok: true,
    info: {
      found: true,
      venue: row.venue ?? null,
      serviceRegion: row.service_region ?? null,
      venueZipCode: row.venue_zip_code ?? null,
      range: parseTravelRange(row.invite_max_drive_minutes, columnMissing),
    },
  };
}

type OverrideDetail = { tournament_id?: unknown; captain_id?: unknown; user_id?: unknown; allow?: unknown };

/** Latest admin decision for this player on this team: true = allowed despite the range, false = revoked, null = none. */
export async function loadRangeOverride(admin: SupabaseClient, captainId: string, userId: string): Promise<boolean> {
  try {
    const { data, error } = await admin
      .from("admin_audit_log")
      .select("detail,created_at")
      .eq("action", OVERRIDE_AUDIT_ACTION)
      .order("created_at", { ascending: false })
      .limit(500);
    if (error || !data) return false;
    for (const row of data as { detail?: OverrideDetail | null }[]) {
      const d = row.detail;
      if (!d || String(d.captain_id) !== captainId || String(d.user_id) !== userId) continue;
      return d.allow !== false; // the newest matching row wins
    }
  } catch {
    // an unreadable audit log never blocks anybody
  }
  return false;
}

export type TravelProfile = { id: string; zip_code?: string | null; nearest_venue?: string | null };

/**
 * Is this player inside the limit? A player whose drive time is known is judged by the minutes.
 * A player with no usable drive time (no saved ZIP, unknown ZIP, no map key, map service down) falls back to the venue region
 * on their profile; a player with no saved location at all is let through, because nothing says they live far away.
 */
export async function withinTravelLimit(
  profile: TravelProfile,
  tournament: { venue: string | null; serviceRegion: string | null; venueZipCode: string | null },
  limitMinutes: number | null,
  cache?: DriveMinutesCache,
): Promise<boolean> {
  if (limitMinutes == null) return true;
  const regionOk = () => profileMatchesRunServiceRegion(profile.nearest_venue, tournament.serviceRegion);
  const dest = resolveDriveTimeDestination({
    venueZipCode: tournament.venueZipCode,
    locationPrivate: null,
    serviceRegion: tournament.serviceRegion,
    venueName: tournament.venue,
  });
  const zip5 = normalizeUsZipDigits(profile.zip_code ?? null);
  if (!dest || !zip5) return regionOk();
  const minutes = (await googleDriveMinutesFromZipsToDestination([zip5], dest, cache)).get(zip5);
  if (minutes == null) return regionOk();
  return minutes <= limitMinutes;
}

export type TravelDecision = { ok: true; via: "in_range" | "no_limit" | "override" } | { ok: false; code: "player_outside_tournament_drive_range" } | { ok: false; code: "tournament_not_found" | "lookup_failed"; detail?: string };

/** The single check behind invites and join requests. */
export async function checkTravelRange(
  admin: SupabaseClient,
  args: { tournamentId: string; captainId: string; player: TravelProfile },
): Promise<TravelDecision> {
  const t = await loadTournamentTravel(admin, args.tournamentId);
  if (!t.ok) return { ok: false, code: "lookup_failed", detail: t.error };
  if (!t.info.found) return { ok: false, code: "tournament_not_found" };
  if (t.info.range.limitMinutes == null) return { ok: true, via: "no_limit" };
  if (await loadRangeOverride(admin, args.captainId, args.player.id)) return { ok: true, via: "override" };
  const inside = await withinTravelLimit(args.player, t.info, t.info.range.limitMinutes);
  return inside ? { ok: true, via: "in_range" } : { ok: false, code: "player_outside_tournament_drive_range" };
}
