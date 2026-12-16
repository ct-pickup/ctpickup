import { describe, expect, it } from "vitest";
import {
  GROUP_NAMES,
  defaultGroupSizes,
  isSupportedTeamCount,
  knockoutShape,
  parseGroupLayout,
  planFormat,
  scheduleAllGroups,
  scheduleGroup,
  validateGroupSizes,
} from "../../lib/tournament/tournamentFormat";
import { drawSeededGroups, seededRandom, type DrawTeam } from "../../lib/tournament/seededDraw";
import { planFirstKnockoutRound, rankGroup, stableDrawValue, strengthOf, type GroupFinish, type Qualifier } from "../../lib/tournament/knockoutPairing";
import { planAdvancement, projectKnockout, type BracketMatch } from "../../lib/tournament/bracketLogic";

const choose2 = (n: number) => (n * (n - 1)) / 2;
const TEAM_COUNTS = [8, 9, 10, 11, 12, 13, 14, 15, 16];
const ids = (n: number, p = "t") => Array.from({ length: n }, (_, i) => `${p}${i}`);

describe("default layout for 8 to 16 teams", () => {
  const expected: Record<number, number[]> = { 8: [4, 4], 9: [3, 3, 3], 10: [5, 5], 11: [4, 4, 3], 12: [4, 4, 4], 13: [7, 6], 14: [7, 7], 15: [5, 5, 5], 16: [4, 4, 4, 4] };
  it.each(TEAM_COUNTS)("%i teams", (n) => {
    expect(defaultGroupSizes(n)).toEqual(expected[n]);
    expect(validateGroupSizes(defaultGroupSizes(n)!, n)).toBeNull();
  });
  it("is not defined outside 8 to 16", () => {
    expect(defaultGroupSizes(7)).toBeNull();
    expect(defaultGroupSizes(17)).toBeNull();
    expect(isSupportedTeamCount(16)).toBe(true);
    expect(isSupportedTeamCount(17)).toBe(false);
  });
  it("parses and validates an admin layout", () => {
    expect(parseGroupLayout("7,7")).toEqual([7, 7]);
    expect(parseGroupLayout(" 5 , 5,5 ")).toEqual([5, 5, 5]);
    expect(parseGroupLayout("7;7")).toBeNull();
    expect(parseGroupLayout("")).toBeNull();
    expect(validateGroupSizes([7, 7], 13)).toMatch(/add up to 14/);
    expect(validateGroupSizes([2, 6], 8)).toMatch(/3 to 8/);
    expect(validateGroupSizes([4, 4, 4, 4, 4], 20)).not.toBeNull();
    expect(validateGroupSizes([8, 8], 16)).toBeNull();
  });
});

describe("matches and rounds the admin sees before confirming", () => {
  it("14 teams, 2 groups of 7, once each, 2 fields per group: 21 matches over 11 rounds in each group", () => {
    const p = planFormat([7, 7], 2, 1);
    expect(p.groups.map((g) => [g.matches, g.rounds])).toEqual([[21, 11], [21, 11]]);
    expect(p.groupMatches).toBe(42);
    expect(p.groupRounds).toBe(11);
    expect(p.knockoutMatches).toBe(3); // 2 semi-finals and the final
  });
  it.each(TEAM_COUNTS)("%i teams: matches are every pair once", (n) => {
    const sizes = defaultGroupSizes(n)!;
    const p = planFormat(sizes, 2, 1);
    expect(p.groupMatches).toBe(sizes.reduce((s, k) => s + choose2(k), 0));
    expect(p.teamCount).toBe(n);
  });
  it("twice each doubles the matches", () => {
    expect(planFormat([7, 7], 2, 2).groupMatches).toBe(84);
  });
  it("names the knockout rounds the app already knows", () => {
    expect(knockoutShape(2).map((k) => k.stage)).toEqual(["sf", "final"]);
    expect(knockoutShape(3).map((k) => k.stage)).toEqual(["qf", "sf", "final"]);
    expect(knockoutShape(4).map((k) => k.stage)).toEqual(["qf", "sf", "final"]);
  });
});

describe("rounds: nobody plays twice in a round and fields are never exceeded", () => {
  for (const n of TEAM_COUNTS) {
    for (const fields of [1, 2, 3, 4]) {
      for (const meetings of [1, 2] as const) {
        it(`${n} teams, ${fields} fields, ${meetings}x`, () => {
          const sizes = defaultGroupSizes(n)!;
          const groups = sizes.map((s, g) => ids(s, `g${g}t`));
          const all = scheduleAllGroups(groups, fields, meetings);
          // every pair meets exactly `meetings` times
          const seen = new Map<string, number>();
          for (const m of all) seen.set([m.team_a_id, m.team_b_id].sort().join("|"), (seen.get([m.team_a_id, m.team_b_id].sort().join("|")) ?? 0) + 1);
          expect(seen.size).toBe(sizes.reduce((s, k) => s + choose2(k), 0));
          for (const c of seen.values()) expect(c).toBe(meetings);
          // per group and round: at most `fields` matches, nobody twice
          const byRound = new Map<string, { n: number; teams: Set<string> }>();
          for (const m of all) {
            const key = `${m.group}|${m.round}`;
            const slot = byRound.get(key) ?? { n: 0, teams: new Set<string>() };
            expect(slot.teams.has(m.team_a_id) || slot.teams.has(m.team_b_id)).toBe(false);
            slot.teams.add(m.team_a_id);
            slot.teams.add(m.team_b_id);
            slot.n += 1;
            expect(slot.n).toBeLessThanOrEqual(fields);
            byRound.set(key, slot);
          }
          // match_number order is the playing order: rounds never go backwards
          for (let i = 1; i < all.length; i++) expect(all[i]!.round).toBeGreaterThanOrEqual(all[i - 1]!.round);
          // the fewest possible rounds
          const perRound = (size: number) => Math.min(fields, Math.floor(size / 2));
          for (let g = 0; g < sizes.length; g++) {
            const rounds = Math.max(...all.filter((m) => m.group === g).map((m) => m.round));
            expect(rounds).toBe(Math.ceil(choose2(sizes[g]!) / perRound(sizes[g]!)) * meetings);
          }
        });
      }
    }
  }
  it("a group of 7 with 2 fields: 21 matches over 11 rounds", () => {
    const r = scheduleGroup(ids(7), 2, 1);
    expect(r).toHaveLength(11);
    expect(r.reduce((s, x) => s + x.pairs.length, 0)).toBe(21);
  });
  it("the second meeting swaps home and away and comes after the first", () => {
    const r = scheduleGroup(ids(4), 2, 2);
    expect(r).toHaveLength(6);
    const first = new Set(r.slice(0, 3).flatMap((x) => x.pairs.map(([a, b]) => `${a}>${b}`)));
    for (const [a, b] of r.slice(3).flatMap((x) => x.pairs)) expect(first.has(`${b}>${a}`)).toBe(true);
  });
});

const rated = (n: number): DrawTeam[] => Array.from({ length: n }, (_, i) => ({ id: `team${i + 1}`, name: `Team ${i + 1}`, avg: 4.5 - i * 0.1 }));

describe("the seeded draw works for every size", () => {
  for (const n of TEAM_COUNTS) {
    it(`${n} teams: group sizes, pots, and top seeds in different groups (300 draws)`, () => {
      const sizes = defaultGroupSizes(n)!;
      const groupCount = sizes.length;
      const homes = new Map<number, Set<string>>(); // seed -> groups it landed in
      for (let s = 1; s <= 300; s++) {
        const draw = drawSeededGroups(rated(n), seededRandom(s), sizes);
        expect(draw.groups.map((g) => g.teams.length)).toEqual(sizes);
        expect(draw.groups.map((g) => g.name)).toEqual(GROUP_NAMES.slice(0, groupCount));
        // the top `groupCount` seeds are always in different groups
        const top = draw.ranked.filter((t) => t.seed <= groupCount).map((t) => draw.groups.findIndex((g) => g.teams.some((x) => x.id === t.id)));
        expect(new Set(top).size).toBe(groupCount);
        // no two teams of one pot in the same group
        for (const g of draw.groups) {
          const pots = g.teams.map((t) => t.pot);
          expect(new Set(pots).size).toBe(pots.length);
        }
        for (const t of draw.ranked) {
          const gi = draw.groups.findIndex((g) => g.teams.some((x) => x.id === t.id));
          const set = homes.get(t.seed) ?? new Set<string>();
          set.add(String(gi));
          homes.set(t.seed, set);
        }
      }
      // still random within a pot: seed 1 lands in more than one group over 300 draws
      expect(homes.get(1)!.size).toBeGreaterThan(1);
    });
  }
  it("every team is dealt exactly once", () => {
    const draw = drawSeededGroups(rated(13), seededRandom(5), [7, 6]);
    expect(draw.groups.flatMap((g) => g.teams.map((t) => t.id)).sort()).toEqual(rated(13).map((t) => t.id).sort());
  });
});

describe("tiebreakers inside a group", () => {
  const m = (team_id: string, points: number, goal_difference: number, goals_for: number, extra: Record<string, unknown> = {}) => ({ team_id, points, goal_difference, goals_for, ...extra });
  it("points, then goal difference, then goals scored", () => {
    const r = rankGroup([m("a", 6, 1, 5), m("b", 6, 3, 4), m("c", 6, 3, 6), m("d", 9, 0, 1)], []);
    expect(r.map((x) => x.team_id)).toEqual(["d", "c", "b", "a"]);
  });
  it("then head-to-head among the teams still level", () => {
    const games = [{ team_a_id: "b", team_b_id: "a", score_a: 1, score_b: 0, completed_at: "x" }];
    const r = rankGroup([m("a", 4, 0, 3), m("b", 4, 0, 3)], games);
    expect(r.map((x) => x.team_id)).toEqual(["b", "a"]);
  });
  it("then the stored draw, and the same answer every time", () => {
    const r = rankGroup([m("a", 4, 0, 3, { tiebreak_draw: 0.2 }), m("b", 4, 0, 3, { tiebreak_draw: 0.9 })], []);
    expect(r.map((x) => x.team_id)).toEqual(["b", "a"]);
    const again = rankGroup([m("b", 4, 0, 3, { tiebreak_draw: 0.9 }), m("a", 4, 0, 3, { tiebreak_draw: 0.2 })], []);
    expect(again.map((x) => x.team_id)).toEqual(["b", "a"]);
  });
  it("without the stored draw column the draw is a stable number from the team id", () => {
    expect(stableDrawValue("abc")).toBe(stableDrawValue("abc"));
    expect(stableDrawValue("abc")).not.toBe(stableDrawValue("abd"));
    const r1 = rankGroup([m("x1", 4, 0, 3), m("x2", 4, 0, 3)], []);
    const r2 = rankGroup([m("x2", 4, 0, 3), m("x1", 4, 0, 3)], []);
    expect(r1.map((x) => x.team_id)).toEqual(r2.map((x) => x.team_id));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------
const q = (team_id: string, group: number, ppg: number, gd = 0, gf = 0): Qualifier => ({ team_id, group, strength: [ppg, gd, gf, 0] });
function finishes(groups: number, spec?: Record<string, [number, number, number]>): GroupFinish[] {
  return Array.from({ length: groups }, (_, g) => {
    const W = GROUP_NAMES[g]!;
    const w = spec?.[`${W}1`] ?? [2.5 - g * 0.1, 3, 6];
    const r = spec?.[`${W}2`] ?? [1.5 - g * 0.1, 0, 3];
    return { winner: q(`${W}1`, g, w[0], w[1], w[2]), runner: q(`${W}2`, g, r[0], r[1], r[2]) };
  });
}
function asMatches(rows: { team_a_id: string; team_b_id: string | null; is_bye: boolean }[], stage: string): BracketMatch[] {
  return rows.map((r, i) => ({ id: `m${i}`, stage, match_number: 1000 + i, team_a_id: r.team_a_id, team_b_id: r.team_b_id, score_a: null, score_b: null, winner_id: null, is_bye: r.is_bye }));
}

describe("knockout pairings", () => {
  it("2 groups: A winner v B runner-up, B winner v A runner-up, in the semi-finals", () => {
    const k = planFirstKnockoutRound(finishes(2)) as ReturnType<typeof planFirstKnockoutRound> & { stage: string; rows: unknown[] };
    expect(k).toMatchObject({ stage: "sf", rows: [{ team_a_id: "A1", team_b_id: "B2" }, { team_a_id: "B1", team_b_id: "A2" }] });
  });

  it("3 groups: 6 teams, quarter-finals with two byes for the best two winners", () => {
    const k = planFirstKnockoutRound(finishes(3)) as { stage: string; rows: { team_a_id: string; team_b_id: string | null; is_bye: boolean }[] };
    expect(k.stage).toBe("qf");
    expect(k.rows).toHaveLength(4);
    expect(k.rows.filter((r) => r.is_bye).map((r) => r.team_a_id)).toEqual(["A1", "B1"]);
    expect(k.rows[0]).toMatchObject({ team_a_id: "A1", is_bye: true, team_b_id: null });
    // seeds 4 v 5 (runners-up A2 v B2) and 3 v 6 (C1 v C2 would be the same group, so 6 and 5 swap)
    const real = k.rows.filter((r) => !r.is_bye).map((r) => [r.team_a_id, r.team_b_id]);
    expect(real).toEqual([["A2", "C2"], ["C1", "B2"]]);
    for (const [a, b] of real) expect(a![0]).not.toBe(b![0]);
  });

  it("3 groups: the later rounds are semi-finals then a final, with the bye teams already in", () => {
    const k = planFirstKnockoutRound(finishes(3)) as { stage: "qf"; rows: { team_a_id: string; team_b_id: string | null; is_bye: boolean }[] };
    const rounds = projectKnockout(asMatches(k.rows, "qf"));
    expect(rounds.map((r) => r.stage)).toEqual(["qf", "sf", "final"]);
    expect(rounds[1]!.slots[0]).toMatchObject({ team_a_id: "A1", label_b: "Winner of Quarter-final 2" });
    expect(rounds[1]!.slots[1]).toMatchObject({ team_a_id: "B1", label_b: "Winner of Quarter-final 4" });
  });

  it("3 groups: winning the quarter-finals fills in the semi-finals", () => {
    const k = planFirstKnockoutRound(finishes(3)) as { stage: "qf"; rows: { team_a_id: string; team_b_id: string | null; is_bye: boolean }[] };
    const matches = asMatches(k.rows, "qf").map((m) => (m.is_bye ? m : { ...m, score_a: 2, score_b: 1, winner_id: m.team_a_id, completed_at: "x" }));
    const plan = planAdvancement(matches);
    expect(plan.creates.map((c) => [c.stage, c.team_a_id, c.team_b_id])).toEqual([["sf", "A1", "A2"], ["sf", "B1", "C1"]]);
  });

  it("4 groups: 8 teams, quarter-finals, and a group's two teams are in different halves", () => {
    const k = planFirstKnockoutRound(finishes(4)) as { stage: string; rows: { team_a_id: string; team_b_id: string | null; is_bye: boolean }[] };
    expect(k.stage).toBe("qf");
    expect(k.rows.map((r) => [r.team_a_id, r.team_b_id])).toEqual([["A1", "B2"], ["C1", "D2"], ["B1", "A2"], ["D1", "C2"]]);
    expect(k.rows.every((r) => !r.is_bye)).toBe(true);
    const rounds = projectKnockout(asMatches(k.rows, "qf"));
    expect(rounds.map((r) => r.stage)).toEqual(["qf", "sf", "final"]);
    // semi-final 1 holds the winners of quarter-finals 1 and 2 (A1 v B2 and C1 v D2): A1 and A2 can only meet in the final
    expect(rounds[1]!.slots[0]).toMatchObject({ label_a: "Winner of Quarter-final 1", label_b: "Winner of Quarter-final 2" });
    expect(rounds[1]!.slots[1]).toMatchObject({ label_a: "Winner of Quarter-final 3", label_b: "Winner of Quarter-final 4" });
  });

  it("3 groups: seeds follow points per game, so a group of 3 and groups of 4 compare fairly", () => {
    const f = finishes(3, { A1: [2, 0, 0], B1: [2.5, 5, 9], C1: [2.25, 1, 1] });
    const k = planFirstKnockoutRound(f) as { rows: { team_a_id: string; is_bye: boolean }[] };
    expect(k.rows.filter((r) => r.is_bye).map((r) => r.team_a_id)).toEqual(["B1", "C1"]);
  });

  it("strengthOf divides by games played", () => {
    expect(strengthOf({ team_id: "t", points: 6, goal_difference: 3, goals_for: 6, wins: 2, draws: 0, losses: 0, tiebreak_draw: 0.5 })).toEqual([3, 1.5, 3, 0.5]);
  });

  it("refuses a layout with no knockout", () => {
    expect(planFirstKnockoutRound(finishes(5))).toMatchObject({ error: expect.stringContaining("2 to 4 groups") });
  });
});
