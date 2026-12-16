/**
 * The displayed rating ("3.42 stars") and the stored score (0 to 100), converted both ways with the SAME rule the database uses.
 *
 * Forward (public.star_exact, migration 20261102000000): the stored half star s (0.5 .. 5.0) decides the band. Inside the band the
 * score is placed linearly between max(0.5, s - 0.24) and min(5.0, s + 0.24):
 *     exact = round(lo + (hi - lo) * clamp((score - band.lower) / ((band.upper ?? 100) - band.lower), 0, 1), 2)
 * Backward (this file): pick the half star nearest to the typed rating, then solve the same line for the score.
 * Pure functions, no database. The bands mirror star_bands (migration 20261002150000); the route reads the live table and falls back to these.
 */

export type StarBand = { star: number; lower: number; upper: number | null; requires_verified: boolean; min_reliability: number | null };

export const DEFAULT_BANDS: readonly StarBand[] = [
  { star: 0.5, lower: 0, upper: 20, requires_verified: false, min_reliability: null },
  { star: 1.0, lower: 20, upper: 40, requires_verified: false, min_reliability: null },
  { star: 1.5, lower: 40, upper: 50, requires_verified: false, min_reliability: null },
  { star: 2.0, lower: 50, upper: 60, requires_verified: false, min_reliability: null },
  { star: 2.5, lower: 60, upper: 69, requires_verified: false, min_reliability: null },
  { star: 3.0, lower: 69, upper: 78, requires_verified: false, min_reliability: null },
  { star: 3.5, lower: 78, upper: 84, requires_verified: true, min_reliability: null },
  { star: 4.0, lower: 84, upper: 90, requires_verified: true, min_reliability: null },
  { star: 4.5, lower: 90, upper: 95, requires_verified: true, min_reliability: 85 },
  { star: 5.0, lower: 95, upper: null, requires_verified: true, min_reliability: 85 },
];

export const MIN_STARS = 0.5;
export const MAX_STARS = 5.0;

const round2 = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

/** The displayed-rating span of one half star, exactly as star_exact places it. */
export function starSpan(star: number): { lo: number; hi: number } {
  return { lo: Math.max(0.5, star - 0.24), hi: Math.min(5.0, star + 0.24) };
}

/** Forward conversion: what the app shows for a stored score inside a given stored star. Mirrors public.star_exact. */
export function exactForScore(score: number, star: number, bands: readonly StarBand[] = DEFAULT_BANDS): number | null {
  const b = bands.find((x) => x.star === star);
  if (!b) return null;
  const { lo, hi } = starSpan(star);
  const upper = b.upper ?? 100;
  const t = clamp((score - b.lower) / (upper - b.lower), 0, 1);
  return round2(lo + (hi - lo) * t);
}

/** The half star a displayed rating belongs to. Ratings that fall between two stars' ranges (3.25) go to the nearer one. */
export function starForExact(exact: number): number {
  return clamp(Math.round(exact * 2) / 2, MIN_STARS, MAX_STARS);
}

export type ScoreFor = { star: number; score: number; exact: number };

/** Backward conversion: the score to store (and the half star it belongs to) so the app shows `exact`. */
export function scoreForExact(exact: number, bands: readonly StarBand[] = DEFAULT_BANDS): ScoreFor | null {
  const star = starForExact(exact);
  const b = bands.find((x) => x.star === star);
  if (!b) return null;
  const { lo, hi } = starSpan(star);
  const e = clamp(exact, lo, hi);
  const upper = b.upper ?? 100;
  const t = hi === lo ? 0 : (e - lo) / (hi - lo);
  const score = round2(b.lower + t * (upper - b.lower));
  return { star, score, exact: exactForScore(score, star, bands) ?? round2(e) };
}

export type RatingInput = { ok: true; value: number } | { ok: false; message: string };

/** What an admin typed: "3.5", "3,5", " 4 ". Plain-sentence problems, never a code. */
export function parseRatingInput(raw: unknown): RatingInput {
  const text = typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw.trim().replace(",", ".") : "";
  if (!text) return { ok: false, message: "Type a rating, for example 3.5." };
  if (!/^\d{1,2}(\.\d{1,2})?$/.test(text)) return { ok: false, message: "Use a number like 3.5, with at most two decimals." };
  const n = Number(text);
  if (n < MIN_STARS || n > MAX_STARS) return { ok: false, message: `A rating has to be between ${MIN_STARS} and ${MAX_STARS} stars.` };
  return { ok: true, value: n };
}

/** The highest star a player can hold under the normal rules (same as the trigger's cap). */
export function eligibilityCap(verification: string | null | undefined, reliability: number | null | undefined, bands: readonly StarBand[] = DEFAULT_BANDS): number {
  const verified = (verification ?? "self") !== "self";
  const rel = reliability ?? 0;
  let cap = MIN_STARS;
  for (const b of bands) if ((!b.requires_verified || verified) && (b.min_reliability == null || rel >= b.min_reliability)) cap = Math.max(cap, b.star);
  return cap;
}

export const formatStars = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? "" : n.toFixed(2));
