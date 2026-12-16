import { starForExact } from "@/lib/ratings/starScale";

/** The yellow note on a row when the rating is above what the player's eligibility allows (so the next rated game would pull it down). */
export const WARN_VERIFY = "This may drop after their next rated game. Verify them to keep it.";
export const WARN_RELIABILITY = "This may drop after their next rated game. The 4.5 and 5.0 levels also need high reliability, which verifying does not change.";
export const WARN_VERIFY_AND_RELIABILITY = "This may drop after their next rated game. Verify them to keep it. The 4.5 and 5.0 levels also need high reliability, which verifying does not change.";

export type WarningInput = { rating: number | null | undefined; verified: boolean; star_cap: number; star_cap_if_verified: number };

export function ratingWarning(i: WarningInput): string | null {
  if (i.rating == null || !Number.isFinite(i.rating)) return null;
  const star = starForExact(i.rating);
  if (star <= i.star_cap) return null;
  if (i.verified) return WARN_RELIABILITY; // already verified, so only reliability is holding it down
  return star <= i.star_cap_if_verified ? WARN_VERIFY : WARN_VERIFY_AND_RELIABILITY;
}
