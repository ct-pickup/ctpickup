import { describe, expect, it } from "vitest";
import { buildLiveBoard } from "../../lib/tournament/liveBoard";
import { bracketRounds, gamesForTeam, nextGame, playoffTeamIds, slotsByTime } from "../../lib/tournament/liveView";

const SECRETS = ["SECRET_EMAIL@example.com", "SECRET_PHONE_5551234", "pi_SECRET_PAYMENT", "SECRET_RATING_71.23", "SECRET_IG_HANDLE", "SECRET_FULL_NAME_Rivera"];

const captains = [
  { id: "t1", team_name: "Mootz FC", user_id: "u1", captain_email: SECRETS[0], phone: SECRETS[1], payment_intent_id: SECRETS[2], avg: SECRETS[3] },
  { id: "t2", team_name: "Mandem", user_id: "u2", instagram: SECRETS[4] },
  { id: "t3", team_name: "FC Bones", user_id: "u3" },
];

const group = (id: string, team: string, w: number, d: number, l: number, gf: number, ga: number, pts: number) => ({
  id: `m-${team}`, group_id: id, team_id: team, wins: w, draws: d, losses: l, goals_for: gf, goals_against: ga, goal_difference: gf - ga, points: pts, tiebreak_draw: 0.5,
  seed: 1, draw_avg: SECRETS[3],
});

const members = [group("g1", "t1", 2, 0, 0, 5, 1, 6), group("g1", "t2", 1, 0, 1, 3, 3, 3), group("g1", "t3", 0, 0, 2, 1, 5, 0)];

const at = (hhmm: string) => `2026-12-22T${hhmm}:00-05:00`;
const matches = [
  { id: "a", stage: "group", group_name: "A", match_number: 1, team_a_id: "t1", team_b_id: "t2", score_a: 3, score_b: 1, completed_at: at("10:09"), started_at: at("10:00"), scheduled_at: at("10:00"), field_number: 1, is_bye: false, winner_id: "t1" },
  { id: "b", stage: "group", group_name: "A", match_number: 2, team_a_id: "t2", team_b_id: "t3", score_a: 2, score_b: 0, completed_at: at("10:19"), started_at: at("10:10"), scheduled_at: at("10:10"), field_number: 2, is_bye: false, winner_id: "t2" },
  { id: "c", stage: "group", group_name: "A", match_number: 3, team_a_id: "t1", team_b_id: "t3", score_a: null, score_b: null, completed_at: null, started_at: null, scheduled_at: at("10:20"), field_number: 3, is_bye: false, winner_id: null },
];
const goals = [
  { scorer_name: "Sam Rivera", is_own_goal: false },
  { scorer_name: "Sam Rivera", is_own_goal: false },
  { scorer_name: "Lee Park", is_own_goal: false },
  { scorer_name: "Opp Player", is_own_goal: true },
];

const board = () =>
  buildLiveBoard({ tournament: { id: "x", title: "Frost Cup", start_at: at("10:00"), secret: SECRETS[0] }, tiebreak: "frost_cup", captains, matches, members, goals, finished: false });

describe("public live board", () => {
  it("never carries a contact, payment, rating or full-name value", () => {
    const json = JSON.stringify(board());
    for (const s of SECRETS) expect(json).not.toContain(s);
    expect(json).not.toContain("tiebreak_draw");
    expect(json).not.toContain("seed");
  });

  it("shows scorers as First L. and leaves own goals out", () => {
    const b = board();
    expect(b.top_scorers).toEqual([
      { name: "Sam R.", goals: 2, rank: 1 },
      { name: "Lee P.", goals: 1, rank: 2 },
    ]);
  });

  it("adds MVP votes up across the tournament as First L. counts, most votes first", () => {
    const b = buildLiveBoard({
      tournament: { id: "x", title: "Frost Cup" }, tiebreak: "frost_cup", captains, matches, members, goals,
      mvpVotes: [
        { voted_for_name: "Sam Rivera", voter_user_id: "SECRET_VOTER" },
        { voted_for_name: "Lee P." },
        { voted_for_name: "Sam R." },
        { voted_for_name: "  " },
        { voted_for_name: null },
      ],
      finished: false,
    });
    expect(b.mvp_leaders).toEqual([
      { name: "Sam R.", votes: 2, rank: 1 },
      { name: "Lee P.", votes: 1, rank: 2 },
    ]);
    expect(JSON.stringify(b)).not.toContain("SECRET_VOTER");
    expect(board().mvp_leaders).toEqual([]);
  });

  it("carries the field and time of each match, and orders the table", () => {
    const b = board();
    expect(b.matches.map((m) => m.field_number)).toEqual([1, 2, 3]);
    expect(b.standings.map((s) => s.team_id)).toEqual(["t1", "t2", "t3"]);
    expect(b.standings[0]!.played).toBe(2);
    expect(b.tournament.title).toBe("Frost Cup");
  });
});

describe("live view helpers", () => {
  it("lists a team's games in play order with its own score first", () => {
    const b = board();
    const games = gamesForTeam(b, "t2");
    expect(games.map((g) => g.opponent)).toEqual(["Mootz FC", "FC Bones"]);
    expect(games[0]!.own).toBe(1);
    expect(games[0]!.opp).toBe(3);
    expect(games[0]!.result).toBe("L");
    expect(games[1]!.result).toBe("W");
  });

  it("finds the next game, and none when all are played", () => {
    const b = board();
    expect(nextGame(gamesForTeam(b, "t1"))?.opponent).toBe("FC Bones");
    expect(nextGame(gamesForTeam(b, "t2"))).toBeNull();
  });

  it("groups all games by start time", () => {
    const slots = slotsByTime(board().matches);
    expect(slots).toHaveLength(3);
    expect(slots[0]!.matches[0]!.id).toBe("a");
  });

  it("builds knockout rounds and the playoff team list", () => {
    const b = board();
    const withKo = {
      ...b,
      matches: [
        ...b.matches,
        { ...b.matches[0]!, id: "q1", stage: "qf", match_number: 1000, team_a_id: "t2", team_b_id: "t3", score_a: null, score_b: null, status: "scheduled" as const },
      ],
      upcoming: [{ id: "slot:sf:0", stage: "sf", slot: 0, team_a_id: "t1", team_b_id: null, label_a: null, label_b: "Winner of Quarter-final 1", is_bye: false }],
    };
    const rounds = bracketRounds(withKo);
    expect(rounds.map((r) => r.label)).toEqual(["Quarter-final", "Semi-final"]);
    expect([...playoffTeamIds(withKo)].sort()).toEqual(["t1", "t2", "t3"]);
    expect(bracketRounds(b)).toEqual([]);
  });
});
