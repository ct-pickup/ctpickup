import type { SupabaseClient } from "@supabase/supabase-js";
import { eligibilityFor, loadEligibility, type Eligibility } from "@/lib/ratings/eligibility";
import { loadBands } from "@/lib/ratings/adminSetRating";
import { loadExactRatings, loadManualRatedIds } from "@/lib/ratings/exactRatings";
import { profileDisplayName } from "@/lib/tournament/displayNames";

/**
 * "All players" search for the admin Ratings page. Finds any player by name or username, not only players on a tournament roster.
 * The rating itself is still set through setPlayerRating (lib/ratings/adminSetRating.ts): there is no second path.
 * A row carries First L., the displayed stars and whether the player is rated. Never a raw score, email, Instagram handle or payment data.
 */

export const ALL_PLAYERS_PAGE = 25;
const SCAN_CHUNK = 100;
const MAX_SCANS = 10;
const MAX_TOKENS = 4;
const MAX_TOKEN_LENGTH = 40;

export type AllPlayer = { user_id: string; name: string; rating: number | null; rated: boolean; manual: boolean } & Eligibility;
export type AllPlayersPage = { players: AllPlayer[]; next_offset: number | null };

/** Words to look for. Keeps letters, numbers and . _ ' - only, so nothing typed can change the shape of the database filter. */
export function searchTokens(q: string): string[] {
  return String(q ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._'\- ]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim().slice(0, MAX_TOKEN_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_TOKENS);
}

export function parseOffset(raw: string | null): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? Math.min(n, 100000) : 0;
}

export async function loadAllPlayers(admin: SupabaseClient, input: { q: string; unratedOnly: boolean; approvedOnly: boolean; offset: number }): Promise<AllPlayersPage | { error: string }> {
  const tokens = searchTokens(input.q);
  const manualIds = await loadManualRatedIds(admin);
  const bands = await loadBands(admin);
  const out: AllPlayer[] = [];
  let scan = input.offset;
  let exhausted = false;

  for (let i = 0; i < MAX_SCANS && out.length < ALL_PLAYERS_PAGE && !exhausted; i++) {
    let query = admin.from("profiles").select("id,first_name,last_name,username,approved");
    if (input.approvedOnly) query = query.eq("approved", true);
    // every typed word must match the first name, last name or username (partial, any case)
    for (const t of tokens) query = query.or(`first_name.ilike.*${t}*,last_name.ilike.*${t}*,username.ilike.*${t}*`);
    const res = await query.order("last_name", { ascending: true, nullsFirst: false }).order("first_name", { ascending: true, nullsFirst: false }).order("id", { ascending: true }).range(scan, scan + SCAN_CHUNK - 1);
    if (res.error) return { error: "The search did not work. Try again in a moment." };
    const rows = (res.data ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>;
    if (rows.length < SCAN_CHUNK) exhausted = true;
    const ratings = await loadExactRatings(admin, rows.map((r) => String(r.id)));
    const eligibility = await loadEligibility(admin, rows.map((r) => String(r.id)), bands);
    for (let j = 0; j < rows.length; j++) {
      const r = rows[j]!;
      const id = String(r.id);
      const v = ratings.get(id);
      const manual = manualIds?.has(id) === true;
      const rated = !!v && (manual || (v.ratedGames ?? 0) > 0);
      scan += 1;
      if (input.unratedOnly && rated) continue;
      out.push({ user_id: id, name: profileDisplayName(r.first_name, r.last_name), rating: v ? v.exact : null, rated, manual, ...(eligibility.get(id) ?? eligibilityFor("self", null, bands)) });
      if (out.length >= ALL_PLAYERS_PAGE) {
        // stop right after the last row we return, so the next page continues from here
        return { players: out, next_offset: j + 1 < rows.length || !exhausted ? scan : null };
      }
    }
  }
  return { players: out, next_offset: exhausted ? null : scan };
}
