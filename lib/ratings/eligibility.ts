import type { SupabaseClient } from "@supabase/supabase-js";
import { DEFAULT_BANDS, eligibilityCap, type StarBand } from "@/lib/ratings/starScale";

/**
 * What a player's rating is allowed to be under the normal rules (the same cap the database trigger player_ratings_set_star applies after every rated game).
 * Stars only: the page never sees a raw score or a reliability number.
 */
export const ADMIN_SET_VERIFICATION_ACTION = "admin_set_verification";
export const ADMIN_SET_RELIABILITY_ACTION = "admin_set_reliability";
/** A "known elite player" is given exactly the reliability the 4.5 and 5.0 levels ask for, never more. */
export const ELITE_RELIABILITY = 85;
/** player_ratings.reliability defaults to this for a new row. */
const DEFAULT_RELIABILITY = 92;
const CHUNK = 200;

export type Eligibility = {
  /** player_ratings.verification is anything other than 'self'. */
  verified: boolean;
  /** The highest star this player can hold right now. */
  star_cap: number;
  /** The highest star they could hold once verified (reliability still applies for 4.5 and 5.0). */
  star_cap_if_verified: number;
};

export function eligibilityFor(verification: string | null | undefined, reliability: number | null | undefined, bands: readonly StarBand[] = DEFAULT_BANDS): Eligibility {
  const rel = reliability == null || !Number.isFinite(Number(reliability)) ? DEFAULT_RELIABILITY : Number(reliability);
  const v = verification ?? "self";
  return { verified: v !== "self", star_cap: eligibilityCap(v, rel, bands), star_cap_if_verified: eligibilityCap("document", rel, bands) };
}

/** Eligibility for many players. A player with no rating row yet is unverified with the default reliability. */
export async function loadEligibility(admin: SupabaseClient, ids: readonly string[], bands: readonly StarBand[] = DEFAULT_BANDS): Promise<Map<string, Eligibility>> {
  const out = new Map<string, Eligibility>();
  const unique = Array.from(new Set(ids.filter(Boolean)));
  for (let i = 0; i < unique.length; i += CHUNK) {
    const { data, error } = await admin.from("player_ratings").select("user_id,verification,reliability").in("user_id", unique.slice(i, i + CHUNK));
    if (error) break;
    for (const r of (data ?? []) as Array<{ user_id: string; verification: string | null; reliability: number | string | null }>) {
      out.set(String(r.user_id), eligibilityFor(r.verification, r.reliability == null ? null : Number(r.reliability), bands));
    }
  }
  for (const id of unique) if (!out.has(id)) out.set(id, eligibilityFor("self", null, bands));
  return out;
}

/** The "Known elite player" tick is offered for a verified player whose reliability is below 85 (otherwise there is nothing to raise). */
export function canMarkElite(e: Pick<Eligibility, "verified" | "star_cap_if_verified">): boolean {
  return e.verified && e.star_cap_if_verified < 5;
}

export const elitePrompt = (name: string) =>
  `Mark ${name} as a known elite player? This sets their show-up reliability to ${ELITE_RELIABILITY} so ratings of 4.5 and 5.0 are kept. It never lowers it if it is already higher. Their public reliability ring will show at least ${ELITE_RELIABILITY}. Undo brings the rating back but not the reliability.`;
