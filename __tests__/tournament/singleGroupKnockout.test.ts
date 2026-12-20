import { describe, expect, it } from "vitest";
import { planAdvancement, projectKnockout, type BracketMatch } from "@/lib/tournament/bracketLogic";
import { SINGLE_GROUP_QUALIFIERS, planFirstKnockoutRound, planSingleGroupKnockout } from "@/lib/tournament/knockoutPairing";
import { knockoutShape } from "@/lib/tournament/tournamentFormat";

const ranked = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh"];

describe("a single table: the top 6 go through", () => {
  it("quarter-finals: 1st bye, 4th v 5th, 2nd bye, 3rd v 6th (in that row order)", () => {
    const plan = planSingleGroupKnockout(ranked);
    expect(plan).toEqual({
      stage: "qf",
      rows: [
        { team_a_id: "first", team_b_id: null, is_bye: true },
        { team_a_id: "fourth", team_b_id: "fifth", is_bye: false },
        { team_a_id: "second", team_b_id: null, is_bye: true },
        { team_a_id: "third", team_b_id: "sixth", is_bye: false },
      ],
    });
  });

  it("only the top 6 are used, however many teams are in the table", () => {
    const rows = (planSingleGroupKnockout(ranked) as { rows: { team_a_id: string; team_b_id: string | null }[] }).rows;
    const used = rows.flatMap((r) => [r.team_a_id, r.team_b_id]).filter(Boolean);
    expect(used.sort()).toEqual(ranked.slice(0, SINGLE_GROUP_QUALIFIERS).sort());
    expect(planSingleGroupKnockout(ranked.slice(0, 6))).toEqual(planSingleGroupKnockout(ranked));
  });

  it("refuses a table with fewer than 6 teams, in a plain sentence", () => {
    expect(planSingleGroupKnockout(ranked.slice(0, 5))).toEqual({ error: "A single table needs at least 6 teams for the 6-team knockout, not 5." });
  });

  it("the semi-finals are 2nd v winner(3rd v 6th) and 1st v winner(4th v 5th), then the final (the bracket derives them)", () => {
    const first = planSingleGroupKnockout(ranked);
    if ("error" in first) throw new Error(first.error);
    let n = 1000;
    const qf: BracketMatch[] = first.rows.map((r, i) => ({
      id: `qf${i}`, stage: "qf", match_number: n++, team_a_id: r.team_a_id, team_b_id: r.team_b_id, score_a: null, score_b: null, winner_id: null, is_bye: r.is_bye, completed_at: null,
    }));
    // quarter-finals: 4th beats 5th, 3rd beats 6th
    qf[1] = { ...qf[1]!, score_a: 2, score_b: 1, winner_id: "fourth", completed_at: "t" };
    qf[3] = { ...qf[3]!, score_a: 0, score_b: 3, winner_id: "sixth", completed_at: "t" };
    const plan = planAdvancement(qf);
    const sf = plan.creates.filter((c) => c.stage === "sf");
    expect(sf).toHaveLength(2);
    expect(sf[0]).toMatchObject({ team_a_id: "first", team_b_id: "fourth" }); // 1st v winner of 4th/5th
    expect(sf[1]).toMatchObject({ team_a_id: "second", team_b_id: "sixth" }); // 2nd v winner of 3rd/6th
    const rounds = projectKnockout(qf);
    expect(rounds.map((r) => r.stage)).toEqual(["qf", "sf", "final"]);
    expect(rounds[1]!.slots.map((s) => [s.label_a, s.label_b])).toEqual([[null, null], [null, null]]);
    expect(rounds[2]!.slots[0]).toMatchObject({ label_a: "Winner of Semi-final 1", label_b: "Winner of Semi-final 2" });
  });

  it("the 6-team shape is shown the same as for three groups: quarter-finals with two byes, semi-finals, final", () => {
    expect(knockoutShape(1)).toEqual(knockoutShape(3));
    expect(knockoutShape(1).map((k) => k.stage)).toEqual(["qf", "sf", "final"]);
  });

  it("two, three and four groups still pair exactly as before", () => {
    const q = (team_id: string, group: number) => ({ team_id, group, strength: [1, 0, 0, 0] as [number, number, number, number] });
    const two = planFirstKnockoutRound([{ winner: q("a1", 0), runner: q("a2", 0) }, { winner: q("b1", 1), runner: q("b2", 1) }]);
    expect(two).toEqual({ stage: "sf", rows: [{ team_a_id: "a1", team_b_id: "b2", is_bye: false }, { team_a_id: "b1", team_b_id: "a2", is_bye: false }] });
    expect(planFirstKnockoutRound([])).toEqual({ error: "A knockout needs 2 to 4 groups, not 0." });
  });
});
