import { describe, expect, it } from "vitest";
import {
  REPORT_SLOT_MINUTES,
  checkReport,
  officialGoals,
  orientScores,
  pickCurrentMatch,
  reportsState,
  scorerProblem,
  slotHasEnded,
  teamView,
  type ReportGoal,
  type ScoreReportRow,
} from "@/lib/tournament/teamReportLogic";

const roster = new Map([
  ["k1", "Sam Rivera"],
  ["k2", "Alex Brooks"],
]);
const input = (o: Record<string, unknown>) => ({ own_score: 2, opp_score: 1, goals: [{ key: "k1" }, { key: "k2" }], client_seq: 5, ...o });

describe("scorerProblem: the plain words when the scorers do not add up", () => {
  it("is null when they add up, including 0 to 0", () => {
    expect(scorerProblem(0, 0)).toBeNull();
    expect(scorerProblem(3, 3)).toBeNull();
  });
  it("says how many are missing, and how many to remove", () => {
    expect(scorerProblem(3, 2)).toMatch(/scored 3 goals but only 2 scorers are picked/);
    expect(scorerProblem(1, 0)).toMatch(/scored 1 goal but only 0 scorers are picked\. Tap a name for the last goal/);
    expect(scorerProblem(2, 4)).toMatch(/scored 2 goals but 4 scorers are picked\. Remove 2\./);
    expect(scorerProblem(2, 3)).toMatch(/Remove one\./);
  });
});

describe("checkReport", () => {
  it("accepts a score whose scorers add up, with named players and own goals", () => {
    const r = checkReport(input({ goals: [{ key: "k1" }, { other: true }] }), roster);
    expect(r).toMatchObject({ ok: true, report: { own: 2, opp: 1, clientSeq: 5 } });
    if (r.ok) expect(r.report.goals).toEqual([{ key: "k1", name: "Sam Rivera", other: false }, { key: null, name: "Own goal / other", other: true }]);
  });
  it("lets one player score twice", () => {
    expect(checkReport(input({ goals: [{ key: "k1" }, { key: "k1" }] }), roster).ok).toBe(true);
  });
  it("refuses scores that are not whole numbers from 0 to 99", () => {
    for (const bad of [-1, 100, 1.5, "x", null, undefined, NaN]) {
      expect(checkReport(input({ own_score: bad }), roster)).toMatchObject({ ok: false, code: "bad_score" });
      expect(checkReport(input({ opp_score: bad }), roster)).toMatchObject({ ok: false, code: "bad_score" });
    }
  });
  it("refuses when the scorers do not add up to the team's own score (the other team's score has no scorers to count)", () => {
    expect(checkReport(input({ own_score: 3 }), roster)).toMatchObject({ ok: false, code: "scorers_do_not_add_up" });
    expect(checkReport(input({ own_score: 1 }), roster)).toMatchObject({ ok: false, code: "scorers_do_not_add_up" });
    expect(checkReport(input({ own_score: 0, opp_score: 7, goals: [] }), roster).ok).toBe(true);
  });
  it("refuses a scorer who is not on THIS team's roster", () => {
    expect(checkReport(input({ goals: [{ key: "someone-else" }, { key: "k1" }] }), roster)).toMatchObject({ ok: false, code: "unknown_scorer" });
    expect(checkReport(input({ goals: [{}, { key: "k1" }] }), roster)).toMatchObject({ ok: false, code: "unknown_scorer" });
  });
  it("refuses a goals list that is not a list", () => {
    expect(checkReport(input({ goals: "k1" }), roster)).toMatchObject({ ok: false, code: "bad_goals" });
    expect(checkReport(input({ goals: undefined }), roster)).toMatchObject({ ok: false, code: "bad_goals" });
  });
  it("reads a missing or odd client_seq as 0", () => {
    const r = checkReport(input({ client_seq: "nope" }), roster);
    expect(r.ok && r.report.clientSeq).toBe(0);
  });
});

describe("orientation", () => {
  it("puts own and other scores in the match's team A / team B order, and back", () => {
    expect(orientScores(true, 3, 1)).toEqual({ score_a: 3, score_b: 1 });
    expect(orientScores(false, 3, 1)).toEqual({ score_a: 1, score_b: 3 });
    expect(teamView(true, 3, 1)).toEqual({ own: 3, opp: 1 });
    expect(teamView(false, 3, 1)).toEqual({ own: 1, opp: 3 });
  });
});

const g = (name: string, other = false): ReportGoal => ({ key: other ? null : `key-${name}`, name, other });
const rep = (captain_id: string, score_a: number, score_b: number, goals: ReportGoal[] = []): ScoreReportRow => ({ captain_id, score_a, score_b, goals });

describe("reportsState", () => {
  it("none, one, agree, differ (compared in the match's own order)", () => {
    expect(reportsState([], "A", "B")).toBe("none");
    expect(reportsState([rep("A", 2, 1)], "A", "B")).toBe("one");
    expect(reportsState([rep("B", 2, 1)], "A", "B")).toBe("one");
    expect(reportsState([rep("A", 2, 1), rep("B", 2, 1)], "A", "B")).toBe("agree");
    expect(reportsState([rep("A", 2, 1), rep("B", 1, 2)], "A", "B")).toBe("differ");
    expect(reportsState([rep("A", 2, 2), rep("B", 2, 1)], "A", "B")).toBe("differ");
  });
});

describe("officialGoals", () => {
  it("takes each team's own scorers when its report matches the official score, never an invented name for own goals", () => {
    const out = officialGoals([rep("A", 2, 1, [g("Sam"), g("Own", true)]), rep("B", 2, 1, [g("Kai")])], "A", "B", 2, 1);
    expect(out).toEqual([
      { team_id: "A", scorer_name: "Sam", minute: null, is_own_goal: false },
      { team_id: "B", scorer_name: "Kai", minute: null, is_own_goal: false },
    ]);
  });
  it("leaves out the scorers of a team whose own score is not the accepted one", () => {
    const out = officialGoals([rep("A", 3, 1, [g("Sam"), g("Sam"), g("Max")]), rep("B", 1, 2, [g("Kai"), g("Kai")])], "A", "B", 3, 1);
    expect(out.map((x) => x.scorer_name)).toEqual(["Sam", "Sam", "Max"]); // B said it scored 2 (its report is 1-2 in match order), official B is 1
  });
  it("works with one report", () => {
    expect(officialGoals([rep("B", 0, 1, [g("Kai")])], "A", "B", 0, 1)).toHaveLength(1);
  });
});

const at = (iso: string) => new Date(iso).getTime();
const m = (id: string, time: string | null, done = false, n = 1) => ({ id, scheduled_at: time, completed_at: done ? "2026-12-27T15:30:00Z" : null, match_number: n });

describe("slot end and the current match", () => {
  it("a slot is over REPORT_SLOT_MINUTES after it starts; no time means never over", () => {
    const start = "2026-12-27T15:00:00Z";
    expect(slotHasEnded({ scheduled_at: start }, at(start) + (REPORT_SLOT_MINUTES * 60_000 - 1))).toBe(false);
    expect(slotHasEnded({ scheduled_at: start }, at(start) + REPORT_SLOT_MINUTES * 60_000)).toBe(true);
    expect(slotHasEnded({ scheduled_at: null }, Date.now() + 1e12)).toBe(false);
  });
  it("picks the slot on now, else the most recent unconfirmed one, else the next, else the last", () => {
    const list = [m("s1", "2026-12-27T15:00:00Z", true, 1), m("s2", "2026-12-27T15:10:00Z", false, 2), m("s3", "2026-12-27T15:20:00Z", false, 3)];
    expect(pickCurrentMatch(list, at("2026-12-27T14:00:00Z"))).toBe("s2"); // nothing started: the next one that is not confirmed
    expect(pickCurrentMatch(list, at("2026-12-27T15:12:00Z"))).toBe("s2"); // on now
    expect(pickCurrentMatch(list, at("2026-12-27T15:19:00Z"))).toBe("s2"); // just finished, nothing official yet
    expect(pickCurrentMatch(list, at("2026-12-27T15:21:00Z"))).toBe("s3"); // the later slot has started
    expect(pickCurrentMatch(list.map((x) => ({ ...x, completed_at: "x" })), at("2026-12-27T16:00:00Z"))).toBe("s3"); // all done: the last
    expect(pickCurrentMatch([], 0)).toBeNull();
  });
});
