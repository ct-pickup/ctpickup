import type { PublicPickupRunRow } from "@/lib/pickup/publicUpcomingRuns";
import { HUB_REGIONS } from "@/lib/pickup/hubRegions";
import { isSelectPickupRunType } from "@/lib/pickup/pickupRunType";
import {
  effectiveMaxDriveMinutes,
  MAX_MAX_DRIVE_MINUTES,
} from "@/lib/pickup/profileMaxDriveFilter";
import { milesFromZipToRunLocation } from "@/lib/pickup/runVenueDistance";
import {
  driveMinutesFromZipToDestination,
  resolveDriveTimeDestination,
} from "@/lib/venueDistance";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchRunTimeTbdIds } from "@/lib/pickup/runTimeTbd";


/**
 * The Games tab's list of upcoming runs for one hub region (GET /api/pickup/region-runs), as a function so another route can use the
 * very same region, drive time and invite rules. Moved here unchanged from the route.
 */
const ROUTE = "pickup/region-runs";
export const LIST_STATUSES = ["planning", "likely_on", "active"] as const;

function normalizeRegionCode(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const u = String(raw).trim().toUpperCase();
  return HUB_REGIONS.has(u) ? u : raw.trim() ? String(raw).trim().toUpperCase() : null;
}

type RunRow = Pick<
  PublicPickupRunRow,
  | "id"
  | "title"
  | "status"
  | "start_at"
  | "run_type"
  | "capacity"
  | "fee_cents"
  | "service_region"
  | "final_slot_id"
> & { location_private?: string | null; venue_zip_code?: string | null };

export type RowOut = {
  id: string;
  title: string | null;
  status: string;
  start_at: string | null;
  time_tbd: boolean;
  run_type: string | null;
  capacity: number;
  fee_cents: number;
  service_region: string | null;
  confirmed_count: number;
  final_slot_id: string | null;
  distance_miles: number | null;
  drive_minutes: number | null;
};


export type RegionRunsResult =
  | { ok: true; runs: RowOut[]; filter: { zip: string | null; max_drive_minutes: number | null; region: string; include_nearby_regions: boolean }; userId: string | null }
  | { ok: false };

export async function loadRegionRuns(admin: SupabaseClient, hubRegion: string, token: string | null): Promise<RegionRunsResult> {
    let playerZip: string | null = null;
    let maxDriveMinutes: number | null = null;
    let userId: string | null = null;

    if (token) {
      const u = await admin.auth.getUser(token);
      userId = u.data.user?.id || null;
      if (userId) {
        const prof = await admin
          .from("profiles")
          .select("zip_code,max_drive_minutes")
          .eq("id", userId)
          .maybeSingle();
        if (!prof.error && prof.data) {
          const zipRaw = prof.data.zip_code != null ? String(prof.data.zip_code).trim() : "";
          const digits = zipRaw.replace(/\D/g, "").slice(0, 5);
          if (digits.length === 5) {
            playerZip = digits;
            maxDriveMinutes = effectiveMaxDriveMinutes(prof.data.max_drive_minutes);
          }
        }
      }
    }

    const includeNearbyRegions =
      playerZip != null && maxDriveMinutes != null && maxDriveMinutes < MAX_MAX_DRIVE_MINUTES;

    let runQuery = admin
      .from("pickup_runs")
      .select(
        "id,title,status,start_at,run_type,capacity,fee_cents,service_region,final_slot_id,location_private,venue_zip_code",
      )
      .in("status", [...LIST_STATUSES]);

    if (!includeNearbyRegions) {
      runQuery = runQuery.eq("service_region", hubRegion);
    }

    const runRes = await runQuery.order("start_at", { ascending: true, nullsFirst: false });

    if (runRes.error) {
      console.error(`[api/${ROUTE}] pickup_runs:`, runRes.error.message, runRes.error);
      return { ok: false };
    }

    const runs = (runRes.data || []) as RunRow[];

    let visibleRuns = runs;
    const selectRunIds = runs.filter((r) => isSelectPickupRunType(r.run_type)).map((r) => r.id);
    if (selectRunIds.length > 0) {
      if (!userId) {
        visibleRuns = runs.filter((r) => !isSelectPickupRunType(r.run_type));
      } else {
        const invRes = await admin
          .from("pickup_run_invites")
          .select("run_id")
          .eq("user_id", userId)
          .in("run_id", selectRunIds);

        if (invRes.error) {
          console.error(`[api/${ROUTE}] pickup_run_invites:`, invRes.error.message, invRes.error);
        }

        const invitedRunIds = new Set((invRes.data || []).map((row) => String(row.run_id)));
        visibleRuns = runs.filter((r) => {
          if (isSelectPickupRunType(r.run_type)) return invitedRunIds.has(String(r.id));
          return true;
        });
      }
    }

    const filterPayload = {
      zip: playerZip,
      max_drive_minutes: maxDriveMinutes,
      region: hubRegion,
      include_nearby_regions: includeNearbyRegions,
    };

    if (!visibleRuns.length) {
      return { ok: true, runs: [], filter: filterPayload, userId };
    }

    const ids = visibleRuns.map((r) => r.id);
    const rsvpRes = await admin
      .from("pickup_run_rsvps")
      .select("run_id,status")
      .in("run_id", ids)
      .eq("status", "confirmed");

    if (rsvpRes.error) {
      console.error(`[api/${ROUTE}] pickup_run_rsvps:`, rsvpRes.error.message, rsvpRes.error);
    }

    const timeTbdIds = await fetchRunTimeTbdIds(admin, ids);

    const confirmedByRun = new Map<string, number>();
    for (const row of rsvpRes.data || []) {
      const rid = String(row.run_id);
      confirmedByRun.set(rid, (confirmedByRun.get(rid) ?? 0) + 1);
    }

    let payload: RowOut[] = await Promise.all(
      visibleRuns.map(async (r) => {
        const regionCode = normalizeRegionCode(r.service_region);
        const dest = resolveDriveTimeDestination({
          venueZipCode: r.venue_zip_code,
          locationPrivate: r.location_private,
          serviceRegion: regionCode,
        });
        const drive_minutes =
          playerZip && dest ? await driveMinutesFromZipToDestination(playerZip, dest) : null;
        const distance_miles = playerZip
          ? milesFromZipToRunLocation(
              playerZip,
              r.location_private ?? null,
              regionCode,
              r.venue_zip_code ?? null,
            )
          : null;
        return {
          id: r.id,
          title: r.title,
          status: r.status,
          start_at: r.start_at,
          time_tbd: timeTbdIds.has(String(r.id)),
          run_type: r.run_type,
          capacity: Number(r.capacity ?? 0),
          fee_cents: Number(r.fee_cents ?? 0),
          service_region: regionCode,
          confirmed_count: confirmedByRun.get(String(r.id)) ?? 0,
          final_slot_id: r.final_slot_id ?? null,
          distance_miles,
          drive_minutes,
        };
      }),
    );

    if (includeNearbyRegions && maxDriveMinutes != null) {
      payload = payload.filter((r) => {
        const inSelectedHub = r.service_region === hubRegion;
        if (inSelectedHub) return true;
        return r.drive_minutes != null && r.drive_minutes <= maxDriveMinutes;
      });
      payload.sort((a, b) => {
        const da = a.distance_miles ?? 9999;
        const db = b.distance_miles ?? 9999;
        if (da !== db) return da - db;
        const ta = a.start_at ? Date.parse(a.start_at) : 0;
        const tb = b.start_at ? Date.parse(b.start_at) : 0;
        return ta - tb;
      });
    } else {
      payload.sort((a, b) => {
        const ta = a.start_at ? Date.parse(a.start_at) : 0;
        const tb = b.start_at ? Date.parse(b.start_at) : 0;
        return ta - tb;
      });
    }

    return { ok: true, runs: payload, filter: filterPayload, userId };
}
