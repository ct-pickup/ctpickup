import { parsePickupStartInput } from "@/lib/datetime/easternWallTime";

/**
 * A tournament start or registration deadline sent by an admin screen -> the UTC instant to store.
 *
 * The released admin app sends the picker's Eastern wall clock with no zone ("2026-12-22T10:00"). The database reads a
 * zone-less text as UTC, which stored 10:00 UTC and showed "5:00 AM EST". So:
 *   - no zone ("YYYY-MM-DDTHH:mm" or with seconds) -> read as America/New_York (daylight saving handled)
 *   - a date only ("YYYY-MM-DD")                    -> noon Eastern that day
 *   - a value with Z or an offset                   -> that exact instant, unchanged
 * Returns null when the text is not a date.
 */
export function tournamentTimeToUtcIso(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim();
  if (!s) return null;
  return parsePickupStartInput(s)?.start_at ?? null;
}
