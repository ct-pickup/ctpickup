import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { fullPersonName, profileDisplayName, publicPersonName } from "@/lib/tournament/displayNames";
import { nameSearchFilter, nameSearchTokens } from "@/lib/admin/nameSearch";

describe("fullPersonName (admin screens only)", () => {
  it("joins first and last name", () => {
    expect(fullPersonName("Sam", "Rivera")).toBe("Sam Rivera");
  });
  it("collapses extra spaces", () => {
    expect(fullPersonName("  Mary   Ann ", "  Van   Dyke ")).toBe("Mary Ann Van Dyke");
  });
  it("shows what exists when a name is missing: no gap, no dangling period", () => {
    expect(fullPersonName("Sam", null)).toBe("Sam");
    expect(fullPersonName("Sam", "")).toBe("Sam");
    expect(fullPersonName("Sam", "   ")).toBe("Sam");
    expect(fullPersonName("Sam", ".")).toBe("Sam");
    expect(fullPersonName("Sam", "R.")).toBe("Sam R");
    expect(fullPersonName(null, "Rivera")).toBe("Rivera");
    expect(fullPersonName(undefined, undefined)).toBe("Player");
    expect(fullPersonName("", "")).toBe("Player");
  });
  it("the player-facing helpers still shorten", () => {
    expect(profileDisplayName("Sam", "Rivera")).toBe("Sam R.");
    expect(publicPersonName("Sam Rivera")).toBe("Sam R.");
    expect(profileDisplayName("Sam", null)).toBe("Sam");
  });
});

describe("admin name search words", () => {
  it("splits on any spaces, lower-cases and keeps at most 4 words", () => {
    expect(nameSearchTokens("  Sam    RIVERA ")).toEqual(["sam", "rivera"]);
    expect(nameSearchTokens("a b c d e")).toHaveLength(4);
    expect(nameSearchTokens(",()*%")).toEqual([]);
  });
  it("each word matches first name, last name or username, and a trailing period is optional", () => {
    expect(nameSearchFilter("sam")).toBe("first_name.ilike.*sam*,last_name.ilike.*sam*,username.ilike.*sam*");
    expect(nameSearchFilter("r.")).toContain("last_name.ilike.*r*");
    expect(nameSearchFilter("r.")).toContain("last_name.ilike.*r.*");
  });
});

/** Every file a player or a visitor can reach, as a source check: none may build a full name. */
function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(f)) out.push(p);
  }
  return out;
}

describe("player-facing code never uses the full-name helper", () => {
  const playerFacing = [
    ...walk("app/api/tournament"),
    "lib/tournament/publicBracket.ts",
    "lib/tournament/displayNames.ts",
    ...walk("app/tournament"),
    ...walk("app/status"),
  ].filter((f) => !f.endsWith("displayNames.ts"));
  it("has files to check", () => expect(playerFacing.length).toBeGreaterThan(8));
  it("no player-facing route or page imports or calls fullPersonName", () => {
    for (const f of playerFacing) expect(readFileSync(f, "utf8"), f).not.toMatch(/fullPersonName/);
  });
  it("the admin code that should show full names does", () => {
    for (const f of ["lib/tournament/adminTeamRoster.ts", "lib/ratings/allPlayers.ts", "lib/ratings/adminSetRating.ts", "app/api/admin/tournaments/bracket/route.ts"]) {
      expect(readFileSync(f, "utf8"), f).toMatch(/fullPersonName/);
    }
  });
  it("the admin code no longer shortens names", () => {
    for (const f of ["lib/tournament/adminTeamRoster.ts", "lib/ratings/allPlayers.ts", "lib/ratings/adminSetRating.ts"]) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/profileDisplayName|publicPersonName/);
    }
  });
});
