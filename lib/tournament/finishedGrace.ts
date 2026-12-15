import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * After the admin presses Finish (tournaments.is_active goes false), players keep seeing the tournament and its results for a while,
 * so the final result does not vanish the moment staff close the books. The window is measured from when the final got its result
 * (its completed_at, which never goes away), the same 24 hours the phone's own list rule (FINISHED_GRACE_MS) was written for. No new
 * column: "finished" is already "final has a result, not active, not canceled".
 */
export const FINISHED_VISIBLE_MS = 24 * 60 * 60 * 1000;

type Row = Record<string, unknown>;

/** Ids of tournaments whose final got its result within the grace window. Read errors mean "none": the list just stays as it was. */
export async function recentlyFinishedTournamentIds(admin: SupabaseClient, now: number = Date.now()): Promise<string[]> {
  const cutoff = new Date(now - FINISHED_VISIBLE_MS).toISOString();
  const r = await admin
    .from("tournament_matches")
    .select("tournament_id, completed_at, is_bye")
    .eq("stage", "final")
    .gte("completed_at", cutoff);
  if (r.error) return [];
  return [...new Set(((r.data ?? []) as Row[]).filter((m) => m.is_bye !== true && m.completed_at != null).map((m) => String(m.tournament_id)))];
}

/** The most recently started tournament in this hub region (or with no region) that is finished but still inside the grace window. */
export async function selectRecentlyFinishedTournamentForRegion(
  admin: SupabaseClient,
  regionCode: string | null,
  now: number = Date.now(),
): Promise<Row | null> {
  const ids = await recentlyFinishedTournamentIds(admin, now);
  if (!ids.length) return null;
  const t = await admin.from("tournaments").select("*").in("id", ids).eq("is_active", false).is("canceled_at", null);
  if (t.error) return null;
  const rows = ((t.data ?? []) as Row[]).sort((a, b) => String(b.start_at ?? "").localeCompare(String(a.start_at ?? "")));
  const region = regionCode ? regionCode.toUpperCase() : null;
  const inRegion = rows.find((r) => region && String(r.service_region ?? "").toUpperCase() === region);
  return inRegion ?? rows.find((r) => r.service_region == null) ?? (region ? null : (rows[0] ?? null));
}
