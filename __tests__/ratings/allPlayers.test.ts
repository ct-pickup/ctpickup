import { describe, expect, it } from "vitest";
import { ALL_PLAYERS_PAGE, parseOffset, searchTokens } from "@/lib/ratings/allPlayers";

describe("All players search words", () => {
  it("lower cases, splits on spaces, and keeps at most 4 words", () => {
    expect(searchTokens("  Sam   RIVERA ")).toEqual(["sam", "rivera"]);
    expect(searchTokens("a b c d e f")).toEqual(["a", "b", "c", "d"]);
  });
  it("drops anything that could change the shape of the database filter", () => {
    expect(searchTokens("a,b)(c*d%e_f")).toEqual(["a", "b", "c", "d"]);
    for (const t of searchTokens("x,or(y.eq.1)*%\"`;")) expect(t).toMatch(/^[\p{L}\p{N}._'-]+$/u);
    expect(searchTokens(",()*%")).toEqual([]);
    expect(searchTokens("")).toEqual([]);
  });
  it("keeps accents, apostrophes, dots and hyphens in names", () => {
    expect(searchTokens("José O'Neil-Smith j.r.")).toEqual(["josé", "o'neil-smith", "j.r."]);
  });
  it("caps a very long word", () => {
    expect(searchTokens("a".repeat(500))[0]!.length).toBe(40);
  });
  it("offsets are whole numbers from 0 and capped", () => {
    expect(parseOffset(null)).toBe(0);
    expect(parseOffset("-5")).toBe(0);
    expect(parseOffset("abc")).toBe(0);
    expect(parseOffset("25.9")).toBe(25);
    expect(parseOffset("999999999")).toBe(100000);
  });
  it("a page is 25 rows", () => expect(ALL_PLAYERS_PAGE).toBe(25));
});
