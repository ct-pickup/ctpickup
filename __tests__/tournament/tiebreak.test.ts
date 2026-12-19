import { describe, expect, it } from "vitest";
import { rankGroup, type GroupMatchLike, type StandingLike } from "@/lib/tournament/knockoutPairing";
import { computeGroupStandings, type StandingsMatch } from "@/lib/tournament/standingsMath";
import {
  GOAL_DIFFERENCE_CAP,
  cappedGoalDifferences,
  parseTiebreakRule,
  rankFrostCup,
  rankGroupByRule,
  strengthsOfSchedule,
  tieNote,
} from "@/lib/tournament/tiebreak";

/** A finished group match "a beat b" with a score. */
const game = (a: string, b: string, sa: number, sb: number): StandingsMatch => ({ team_a_id: a, team_b_id: b, score_a: sa, score_b: sb, completed_at: "2026-12-22T15:00:00Z", stage: "group" });

/** Table rows from matches, like the database does (computeGroupStandings), with a stored draw per team. */
function table(teams: string[], matches: StandingsMatch[], draws: Record<string, number> = {}): { members: StandingLike[]; matches: GroupMatchLike[] } {
  const rows = computeGroupStandings(teams.map((t) => ({ id: `m-${t}`, team_id: t, group_id: "g" })), matches);
  return { members: rows.map((r) => ({ ...r, tiebreak_draw: draws[r.team_id] ?? 0.5 })), matches };
}
const order = (r: { team_id: string }[]) => r.map((x) => x.team_id);

describe("the tiebreaker setting", () => {
  it("anything that is not a known rule reads as the standard rules", () => {
    expect(parseTiebreakRule("frost_cup")).toBe("frost_cup");
    expect(parseTiebreakRule(" FROST_CUP ")).toBe("frost_cup");
    for (const bad of [null, undefined, "", "nonsense", 7, {}]) expect(parseTiebreakRule(bad)).toBe("standard");
  });

  it("the standard rule is the old rankGroup, unchanged", () => {
    const { members, matches } = table(["a", "b", "c", "d", "e"], [game("a", "b", 2, 1), game("b", "c", 0, 0), game("c", "d", 3, 1), game("d", "e", 1, 1), game("e", "a", 0, 2), game("a", "c", 1, 1)], { a: 0.1, b: 0.9, c: 0.4, d: 0.7, e: 0.2 });
    expect(order(rankGroupByRule("standard", members, matches))).toEqual(order(rankGroup(members, matches)));
    for (const r of rankGroupByRule("standard", members, matches)) expect([r.decided_by, r.capped_goal_difference, r.strength_of_schedule]).toEqual([null, null, null]);
  });

  it("the standard rule gives the same order as the old code over many random tables (every group size 3 to 11)", () => {
    let seed = 99;
    const next = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
    for (let round = 0; round < 300; round++) {
      const n = 3 + (round % 9);
      const ids = Array.from({ length: n }, (_, i) => `t${i}`);
      const ms: StandingsMatch[] = [];
      for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) if (next() < 0.85) ms.push(game(ids[i]!, ids[j]!, Math.floor(next() * 5), Math.floor(next() * 5)));
      const draws = Object.fromEntries(ids.map((t) => [t, next()]));
      const { members, matches } = table(ids, ms, draws);
      expect(order(rankGroupByRule("standard", members, matches))).toEqual(order(rankGroup(members, matches)));
    }
  });
});

describe("capped goal difference", () => {
  it("counts each game at most +4 or -4", () => {
    expect(GOAL_DIFFERENCE_CAP).toBe(4);
    const c = cappedGoalDifferences(["x", "y", "z"], [game("x", "y", 9, 0), game("x", "z", 4, 0), game("y", "z", 5, 0), game("z", "x", 0, 3)]);
    // x: +4 (9-0 over y), +4 (4-0 over z), +3 (3-0 over z, listed the other way round)
    expect(c.get("x")).toBe(4 + 4 + 3);
    expect(c.get("y")).toBe(-4 + 4);
    expect(c.get("z")).toBe(-4 + -4 + -3);
  });

  it("ignores a game that is not finished or has no score", () => {
    const open: StandingsMatch = { ...game("x", "y", 9, 0), completed_at: null };
    const c = cappedGoalDifferences(["x", "y"], [open, { ...game("x", "y", 0, 0), score_a: null }]);
    expect([c.get("x"), c.get("y")]).toEqual([0, 0]);
  });
});

describe("strength of schedule", () => {
  it("is the total points of every opponent played", () => {
    const { members, matches } = table(["a", "b", "c"], [game("a", "b", 1, 0), game("b", "c", 2, 0)]);
    // points: a 3, b 3, c 0
    const sos = strengthsOfSchedule(members, matches);
    expect(sos.get("a")).toBe(3); // played b
    expect(sos.get("b")).toBe(3 + 0); // played a and c
    expect(sos.get("c")).toBe(3); // played b
  });

  it("a team that has played nobody has 0", () => {
    const { members, matches } = table(["a", "b"], []);
    expect(strengthsOfSchedule(members, matches).get("a")).toBe(0);
  });
});

describe("Frost Cup order, step by step", () => {
  it("points come first, whatever the other numbers say", () => {
    const { members, matches } = table(["a", "b", "c"], [game("a", "b", 1, 0), game("c", "a", 0, 0), game("b", "c", 9, 0)]);
    // a 4 pts, b 3 pts (huge goal difference), c 1
    expect(order(rankFrostCup(members, matches))).toEqual(["a", "b", "c"]);
  });

  it("1. capped goal difference beats the raw goal difference the standard rule uses", () => {
    // x and y both end on 3 points. x: +9 raw but one 9-0 only counts +4. y has the better capped difference.
    const { members, matches } = table(["x", "y", "p", "q"], [game("x", "p", 9, 0), game("q", "x", 3, 0), game("y", "p", 3, 0), game("q", "y", 1, 0)]);
    expect(members.find((m) => m.team_id === "x")!.goal_difference).toBe(6);
    expect(members.find((m) => m.team_id === "y")!.goal_difference).toBe(2);
    expect(order(rankGroupByRule("standard", members, matches))).toEqual(["q", "x", "y", "p"]);
    const frost = rankFrostCup(members, matches);
    expect(order(frost)).toEqual(["q", "y", "x", "p"]);
    expect(frost.find((t) => t.team_id === "y")!.decided_by).toBe("capped_goal_difference");
    expect(frost.find((t) => t.team_id === "x")!.capped_goal_difference).toBe(1);
    expect(frost.find((t) => t.team_id === "y")!.capped_goal_difference).toBe(2);
  });

  it("2. strength of schedule (total points of opponents) when the capped goal difference is level", () => {
    const ms = [game("x", "a", 2, 0), game("b", "x", 2, 0), game("y", "c", 2, 0), game("d", "y", 2, 0), game("b", "a", 1, 0), game("d", "c", 0, 0)];
    // y has the higher stored draw, so a rule that fell through to the draw would put y first
    const { members, matches } = table(["x", "y", "a", "b", "c", "d"], ms, { x: 0.1, y: 0.9 });
    const get = (id: string) => members.find((m) => m.team_id === id)!;
    expect([get("x").points, get("y").points]).toEqual([3, 3]);
    const frost = rankFrostCup(members, matches);
    expect(frost.find((t) => t.team_id === "x")!.strength_of_schedule).toBe(6); // a 0 + b 6
    expect(frost.find((t) => t.team_id === "y")!.strength_of_schedule).toBe(5); // c 1 + d 4
    const xi = order(frost).indexOf("x");
    const yi = order(frost).indexOf("y");
    expect(xi).toBeLessThan(yi);
    expect(frost.find((t) => t.team_id === "x")!.decided_by).toBe("strength_of_schedule");
    // the standard rule, with the same numbers, falls to the stored draw and puts y first
    expect(order(rankGroupByRule("standard", members, matches)).indexOf("y")).toBeLessThan(order(rankGroupByRule("standard", members, matches)).indexOf("x"));
  });

  it("3. total goals scored when the first two steps are level", () => {
    const ms = [game("x", "a", 3, 1), game("b", "x", 1, 0), game("y", "c", 2, 0), game("d", "y", 1, 0), game("a", "c", 0, 0), game("b", "d", 0, 0)];
    const { members, matches } = table(["x", "y", "a", "b", "c", "d"], ms, { x: 0.1, y: 0.9 });
    const frost = rankFrostCup(members, matches);
    expect(order(frost).indexOf("x")).toBeLessThan(order(frost).indexOf("y"));
    expect(frost.find((t) => t.team_id === "x")!.decided_by).toBe("goals_scored");
    expect(frost.find((t) => t.team_id === "x")!.capped_goal_difference).toBe(frost.find((t) => t.team_id === "y")!.capped_goal_difference);
    expect(frost.find((t) => t.team_id === "x")!.strength_of_schedule).toBe(frost.find((t) => t.team_id === "y")!.strength_of_schedule);
  });

  it("4. head-to-head settles exactly two teams that are level on everything else, even against the stored draw", () => {
    const ms = [game("x", "y", 1, 0), game("m", "x", 1, 0), game("n", "x", 1, 0), game("y", "m", 1, 0), game("n", "y", 1, 0), game("m", "n", 1, 0)];
    // x and y: level on 3 points; m and n: level on 6. The stored draw favours y and n.
    const { members, matches } = table(["x", "y", "m", "n"], ms, { x: 0.1, y: 0.9, m: 0.2, n: 0.8 });
    const frost = rankFrostCup(members, matches);
    expect(order(frost)).toEqual(["m", "n", "x", "y"]);
    for (const t of frost) expect(t.decided_by).toBe("head_to_head");
    expect(tieNote(frost[0]!)).toBe("Level on points. Settled by the game between the two.");
  });

  it("4b. the head-to-head is NOT used when three teams are level: the stored draw decides, even where the games would give a leader", () => {
    // x beat y, y beat z, z beat x: all level on everything
    const ms = [game("x", "y", 1, 0), game("y", "z", 1, 0), game("z", "x", 1, 0)];
    const { members, matches } = table(["x", "y", "z"], ms, { x: 0.2, y: 0.5, z: 0.8 });
    const frost = rankFrostCup(members, matches);
    expect(order(frost)).toEqual(["z", "y", "x"]);
    for (const t of frost) expect(t.decided_by).toBe("draw");
  });

  it("4c. two teams level whose own game was a draw (or never played) go to the stored draw", () => {
    for (const ms of [[game("x", "y", 1, 1)], [] as StandingsMatch[]]) {
      const { members, matches } = table(["x", "y"], ms, { x: 0.3, y: 0.7 });
      const frost = rankFrostCup(members, matches);
      expect(order(frost)).toEqual(["y", "x"]);
      expect(frost.map((t) => t.decided_by)).toEqual(["draw", "draw"]);
    }
  });

  it("5. the stored draw is the last step, and a team with no stored draw still gets a stable answer", () => {
    const ms = [game("x", "y", 1, 1)];
    const a = rankFrostCup(table(["x", "y"], ms).members.map((m) => ({ ...m, tiebreak_draw: null })), ms);
    const b = rankFrostCup(table(["x", "y"], ms).members.map((m) => ({ ...m, tiebreak_draw: null })), ms);
    expect(order(a)).toEqual(order(b));
  });

  it("a team that is alone on its points has no note", () => {
    const { members, matches } = table(["a", "b"], [game("a", "b", 2, 0)]);
    for (const t of rankFrostCup(members, matches)) {
      expect(t.decided_by).toBeNull();
      expect(tieNote(t)).toBeNull();
    }
  });

  it("works when teams have played different numbers of opponents, and with a team that has played nobody", () => {
    const { members, matches } = table(["a", "b", "c", "d", "e"], [game("a", "b", 2, 0), game("a", "c", 1, 0), game("b", "c", 0, 0)]);
    const frost = rankFrostCup(members, matches);
    expect(frost).toHaveLength(5);
    // a 6 points; b and c have 1 each and c lost by less (capped goal difference -1 against -2)
    expect(order(frost).slice(0, 3)).toEqual(["a", "c", "b"]);
    expect(frost.map((t) => t.rank)).toEqual([1, 2, 3, 4, 5]);
  });

  it("is deterministic: the same table gives the same order every time", () => {
    const { members, matches } = table(["x", "y", "m", "n"], [game("x", "y", 1, 0), game("m", "x", 1, 0), game("n", "x", 1, 0), game("y", "m", 1, 0), game("n", "y", 1, 0), game("m", "n", 1, 0)], { x: 0.1, y: 0.9, m: 0.2, n: 0.8 });
    expect(order(rankFrostCup(members, matches))).toEqual(order(rankFrostCup([...members].reverse(), matches)));
  });

  it("an 11-team single table with 6 games each ranks every team exactly once", () => {
    const ids = Array.from({ length: 11 }, (_, i) => `t${i}`);
    const ms: StandingsMatch[] = [];
    for (let i = 0; i < 11; i++) for (const off of [1, 2, 3]) ms.push(game(ids[i]!, ids[(i + off) % 11]!, (i * 3 + off) % 5, (i + off * 2) % 4));
    const { members, matches } = table(ids, ms);
    const frost = rankFrostCup(members, matches);
    expect(new Set(order(frost)).size).toBe(11);
    expect(frost.map((t) => t.rank)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
    for (let i = 1; i < frost.length; i++) expect(frost[i - 1]!.points).toBeGreaterThanOrEqual(frost[i]!.points);
  });
});
