import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { DEFAULT_BANDS, eligibilityCap, exactForScore, parseRatingInput, scoreForExact, starForExact } from "../../lib/ratings/starScale";

describe("the conversion between displayed stars and the stored score", () => {
  it("every rating you can type comes back as the same number the app would show", () => {
    for (let i = 50; i <= 500; i++) {
      const typed = i / 100;
      const r = scoreForExact(typed)!;
      const span = { lo: Math.max(0.5, r.star - 0.24), hi: Math.min(5, r.star + 0.24) };
      const expected = Math.min(span.hi, Math.max(span.lo, typed));
      expect(r.exact, `typed ${typed}`).toBeCloseTo(expected, 2);
      // and the app's own formula applied to the stored score gives the same
      expect(exactForScore(r.score, r.star)).toBe(r.exact);
    }
  });

  it("the stored half star is the nearest half star, 5.0 and 0.5 are the ends", () => {
    expect([starForExact(3.5), starForExact(3.3), starForExact(3.74), starForExact(0.5), starForExact(5)]).toEqual([3.5, 3.5, 3.5, 0.5, 5]);
    expect(scoreForExact(5)!).toMatchObject({ star: 5, score: 100, exact: 5 });
    expect(scoreForExact(0.5)!).toMatchObject({ star: 0.5, score: 0, exact: 0.5 });
  });

  it("a whole star sits in the middle of its band", () => {
    expect(scoreForExact(3.5)!.score).toBe(81);
    expect(scoreForExact(3)!.score).toBe(73.5);
  });

  it("the built-in bands are exactly the bands in the migration", () => {
    const sql = readFileSync("supabase/migrations/20261002150000_star_ratings.sql", "utf8");
    const rows = [...sql.matchAll(/\((\d\.\d),\s*(\d+),\s*(\d+|null),\s*(true|false),\s*(\d+|null)\)/g)].map((m) => ({ star: Number(m[1]), lower: Number(m[2]), upper: m[3] === "null" ? null : Number(m[3]), requires_verified: m[4] === "true", min_reliability: m[5] === "null" ? null : Number(m[5]) }));
    expect(rows).toEqual(DEFAULT_BANDS.map((b) => ({ ...b })));
  });

  it("the forward formula is the one in star_exact (same constants)", () => {
    const sql = readFileSync("supabase/migrations/20261102000000_player_cards_exact_rating.sql", "utf8");
    expect(sql).toContain("greatest(0.5, b.star - 0.24)");
    expect(sql).toContain("least(5.0, b.star + 0.24)");
  });
});

describe("what you type", () => {
  it("accepts 0.5 to 5 with up to two decimals, and a comma", () => {
    for (const ok of ["0.5", "3", "3.5", " 4.25 ", "3,5", "5", "5.0", 4.5]) expect(parseRatingInput(ok).ok, String(ok)).toBe(true);
  });
  it("rejects the rest with a plain sentence and no code", () => {
    for (const bad of ["", " ", "abc", "0.4", "5.01", "6", "-1", "3.456", "3.5.1", null, undefined, {}]) {
      const r = parseRatingInput(bad);
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.message).toMatch(/^[A-Z].*\.$/);
    }
    expect((parseRatingInput("9") as { message: string }).message).toBe("A rating has to be between 0.5 and 5 stars.");
  });
});

describe("what the normal rules would allow", () => {
  it("an unverified player tops out at 3 stars, a verified one with low reliability at 4", () => {
    expect(eligibilityCap("self", 99)).toBe(3);
    expect(eligibilityCap("document", 60)).toBe(4);
    expect(eligibilityCap("document", 90)).toBe(5);
  });
});
