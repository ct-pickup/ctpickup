import { describe, expect, it } from "vitest";

import { DEFAULT_ROSTER_CAP, effectiveRosterCap, rosterIsFull, rosterSlotsOpen } from "@/lib/tournament/rosterCap";
import { seedTeams, type ExactRatingLike } from "@/lib/tournament/seeding";
import { plainTournamentError } from "@/lib/tournament/errorMessages";

describe("roster cap", () => {
  it("is 10 by default and never lower, whatever the team typed in the claim form", () => {
    expect(DEFAULT_ROSTER_CAP).toBe(10);
    for (const typed of [5, 6, 9, 10, null, undefined, "", "abc", 0, -3]) expect(effectiveRosterCap(typed)).toBe(10);
  });
  it("keeps a larger number a team chose", () => {
    expect(effectiveRosterCap(12)).toBe(12);
    expect(effectiveRosterCap("14")).toBe(14);
  });
  it("counts the captain, so a cap of 10 leaves 9 other slots", () => {
    expect(rosterSlotsOpen(6, 0)).toBe(9);
    expect(rosterSlotsOpen(6, 5)).toBe(4); // a team that had filled 6 total can take more
    expect(rosterSlotsOpen(6, 9)).toBe(0);
    expect(rosterSlotsOpen(6, 40)).toBe(0);
  });
  it("is full exactly when 9 invited or accepted players are counted", () => {
    expect(rosterIsFull(6, 8)).toBe(false);
    expect(rosterIsFull(6, 9)).toBe(true);
    expect(rosterIsFull(12, 9)).toBe(false);
    expect(rosterIsFull(12, 11)).toBe(true);
  });
  it("the refusal is a plain sentence", () => {
    const msg = plainTournamentError("roster_full");
    expect(msg).toMatch(/full/i);
    expect(msg).not.toMatch(/roster_full|_/);
  });
});

describe("team averages and seeds with rosters of 7 to 10", () => {
  const mk = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  it("average is per player, so a roster of 10 is not favored over a roster of 7", () => {
    const ratings = new Map<string, ExactRatingLike>();
    const teams = [7, 8, 9, 10].map((n) => ({ id: `t${n}`, team_name: `T${n}`, user_ids: mk(n, `p${n}_`) }));
    for (const t of teams) for (const u of t.user_ids) ratings.set(u, { exact: 3.5, ratedGames: 5 });
    const out = seedTeams(teams, ratings);
    for (const o of out) expect(o.team_avg).toBe(3.5);
  });
  it("unrated players in a 10 player roster count as the field average, not zero", () => {
    const ratings = new Map<string, ExactRatingLike>();
    const a = { id: "a", team_name: "A", user_ids: mk(10, "a") };
    const b = { id: "b", team_name: "B", user_ids: mk(7, "b") };
    for (const u of b.user_ids) ratings.set(u, { exact: 4, ratedGames: 3 });
    for (const u of a.user_ids.slice(0, 5)) ratings.set(u, { exact: 2, ratedGames: 3 });
    const out = seedTeams([a, b], ratings);
    const field = (5 * 2 + 7 * 4) / 12;
    expect(out.find((x) => x.id === "a")!.team_avg).toBe(Math.round(((5 * 2 + 5 * field) / 10) * 100) / 100);
    expect(out.find((x) => x.id === "b")!.seed).toBe(1);
  });
});
