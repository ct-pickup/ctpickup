import type { SupabaseClient } from "@supabase/supabase-js";
import { serviceRegionForVenueName } from "@/lib/pickup/venueServiceRegion";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";

const HUB = new Set(["NY", "CT", "NJ", "MD"]);

/**
 * Region code used for outdoor tournament hub resolution (query param wins when valid).
 */
export async function resolveOutdoorHubRegionForUser(
  admin: SupabaseClient,
  userId: string | null,
  queryRegion: string | null,
): Promise<string | null> {
  const q = queryRegion && HUB.has(queryRegion.trim().toUpperCase()) ? queryRegion.trim().toUpperCase() : null;
  if (q) return q;

  if (!userId) return null;

  const { data: prof } = await admin.from("profiles").select("nearest_venue").eq("id", userId).maybeSingle();
  const nv = prof?.nearest_venue != null ? String(prof.nearest_venue).trim() : "";
  if (!nv) return null;
  const mapped = serviceRegionForVenueName(nv);
  return mapped && HUB.has(mapped) ? mapped : null;
}

export type BracketAccess = { ok: true } | { ok: false; reason: "not_found" | "not_approved" | "hidden" };

/**
 * Any approved player (or admin) may view a tournament's bracket; region is not gated. A tournament whose slug starts with test- is
 * hidden from everyone but staff, even while it is switched on, and answers as "hidden" (not "not found").
 */
export async function bracketAccessForUser(admin: SupabaseClient, userId: string, tournamentId: string): Promise<BracketAccess> {
  const { data: t } = await admin.from("tournaments").select("id,slug").eq("id", tournamentId).maybeSingle();
  if (!t) return { ok: false, reason: "not_found" };

  const { data: prof } = await admin.from("profiles").select("approved,is_admin").eq("id", userId).maybeSingle();
  const isAdmin = prof?.is_admin === true;
  if (prof?.approved !== true && !isAdmin) return { ok: false, reason: "not_approved" };
  if (isTestTournamentSlug((t as { slug?: unknown }).slug) && !isAdmin) return { ok: false, reason: "hidden" };
  return { ok: true };
}

/** Any approved player (or admin) may view any outdoor tournament bracket; region is not gated. */
export async function userMayViewOutdoorTournamentBracket(
  admin: SupabaseClient,
  userId: string,
  tournamentId: string,
): Promise<boolean> {
  return (await bracketAccessForUser(admin, userId, tournamentId)).ok;
}
