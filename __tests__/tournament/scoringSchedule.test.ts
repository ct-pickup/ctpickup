import { describe, expect, it } from "vitest";
import { easternClock, fieldPlan, matchPlace, sectionsForScoring, type AdminMatch } from "@/lib/tournament/scoringUi";

const m = (over: Partial<AdminMatch> & { match_number: number }): AdminMatch => ({
  id: `m${over.match_number}`, stage: "group", group_name: "A", team_a_id: `a${over.match_number}`, team_b_id: `b${over.match_number}`,
  score_a: null, score_b: null, winner_id: null, is_bye: false, completed_at: null, ...over,
});
// 10:00 and 10:10 Eastern on 22 Dec 2026 (EST, UTC-5)
const T1 = "2026-12-22T15:00:00Z";
const T2 = "2026-12-22T15:10:00Z";

describe("time and field on the scoring page", () => {
  it("shows the time in Eastern, whatever the browser's zone", () => {
    expect(easternClock(T1)).toBe("10:00 AM");
    expect(easternClock("2026-07-04T14:00:00Z")).toBe("10:00 AM"); // summer: UTC-4
    expect(easternClock("2026-12-22T17:20:00Z")).toBe("12:20 PM");
    expect(easternClock(null)).toBe("");
    expect(easternClock("not a time")).toBe("");
  });

  it("matchPlace joins time and field, and shows only what is stored (never invents a field)", () => {
    expect(matchPlace({ scheduled_at: T1, field_number: 3 })).toBe("10:00 AM · Field 3");
    expect(matchPlace({ scheduled_at: T1, field_number: null })).toBe("10:00 AM");
    expect(matchPlace({ scheduled_at: null, field_number: 2 })).toBe("Field 2");
    expect(matchPlace({})).toBe("");
  });

  it("an imported schedule reads in time order: one heading per slot with its time, field 1 first inside it", () => {
    // stored out of order on purpose
    const list = [
      m({ match_number: 4, round_number: 2, scheduled_at: T2, field_number: 2 }),
      m({ match_number: 2, round_number: 1, scheduled_at: T1, field_number: 2 }),
      m({ match_number: 3, round_number: 2, scheduled_at: T2, field_number: 1 }),
      m({ match_number: 1, round_number: 1, scheduled_at: T1, field_number: 1 }),
    ];
    const [group] = sectionsForScoring(list);
    expect(group!.rounds.map((r) => r.label)).toEqual(["Slot 1 · 10:00 AM", "Slot 2 · 10:10 AM"]);
    expect(group!.rounds.map((r) => r.matches.map((x) => x.field_number))).toEqual([[1, 2], [1, 2]]);
    expect(group!.rounds[1]!.matches.map((x) => x.match_number)).toEqual([3, 4]);
  });

  it("a tournament without times or fields reads exactly as before (Round N, match number order)", () => {
    const list = [m({ match_number: 2, round_number: 1 }), m({ match_number: 1, round_number: 1 }), m({ match_number: 3, round_number: 2 })];
    const [group] = sectionsForScoring(list);
    expect(group!.rounds.map((r) => r.label)).toEqual(["Round 1", "Round 2"]);
    expect(group!.rounds[0]!.matches.map((x) => x.match_number)).toEqual([1, 2]);
  });

  it("matches with no round number at all still list as plain matches", () => {
    const [group] = sectionsForScoring([m({ match_number: 1 }), m({ match_number: 2 })]);
    expect(group!.rounds.map((r) => r.label)).toEqual(["Matches"]);
  });

  it("the field planner keeps working on one table: what is left, who is next, no team on two fields", () => {
    const list = [
      m({ match_number: 1, round_number: 1, team_a_id: "x", team_b_id: "y", started_at: T1 }),
      m({ match_number: 2, round_number: 1, team_a_id: "z", team_b_id: "w" }),
      m({ match_number: 3, round_number: 2, team_a_id: "x", team_b_id: "z" }),
    ];
    const plan = fieldPlan(list, 4);
    expect(plan.unscoredTotal).toBe(3);
    expect(plan.perGroup).toHaveLength(1);
    expect(plan.perGroup[0]!.unscored).toBe(3);
    const busy = [...plan.live, ...plan.startNow].flatMap((x) => [x.team_a_id, x.team_b_id]);
    expect(new Set(busy).size).toBe(busy.length);
  });
});
