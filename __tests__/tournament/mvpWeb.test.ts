import { describe, expect, it } from "vitest";
import { liveSignInHref, matchIsMvpVotable, mvpRowState, parseMvpResponse, topMvp, votesLabel } from "../../lib/tournament/mvpWeb";

const base = { team_b_id: "t2", is_bye: false, score_a: 2, score_b: 1 };

describe("web MVP voting helpers", () => {
  it("opens a match for MVP votes only with two teams and both scores", () => {
    expect(matchIsMvpVotable(base)).toBe(true);
    expect(matchIsMvpVotable({ ...base, score_a: null })).toBe(false);
    expect(matchIsMvpVotable({ ...base, score_b: null })).toBe(false);
    expect(matchIsMvpVotable({ ...base, team_b_id: null })).toBe(false);
    expect(matchIsMvpVotable({ ...base, is_bye: true })).toBe(false);
    expect(matchIsMvpVotable({ ...base, score_a: 0, score_b: 0 })).toBe(true);
  });

  it("reads the server answer and ignores junk", () => {
    expect(parseMvpResponse(null)).toBeNull();
    expect(parseMvpResponse("x")).toBeNull();
    const info = parseMvpResponse({
      tallies: [{ name: "Sam R.", votes: 2, is_winner: true }, { name: "", votes: 1 }, { name: "Lee K.", votes: -1 }, 5],
      my_vote: " Sam R. ",
      can_vote: true,
      eligible_players: ["Sam R.", " ", "Lee K.", 3],
    });
    expect(info).toEqual({
      tallies: [{ name: "Sam R.", votes: 2, is_winner: true }],
      my_vote: "Sam R.",
      can_vote: true,
      eligible_players: ["Sam R.", "Lee K."],
    });
  });

  it("picks the leader, or the first of a tie", () => {
    expect(topMvp([])).toBeNull();
    expect(topMvp([{ name: "A B.", votes: 1, is_winner: true }, { name: "C D.", votes: 1, is_winner: true }])).toEqual({ name: "A B.", votes: 1 });
    expect(topMvp([{ name: "A B.", votes: 1, is_winner: false }])).toEqual({ name: "A B.", votes: 1 });
  });

  it("chooses what the row under a match says", () => {
    const none = { tallies: [], my_vote: null, can_vote: false, eligible_players: [] as string[] };
    expect(mvpRowState(none)).toEqual({ kind: "none" });
    expect(mvpRowState({ ...none, can_vote: true, eligible_players: ["A B."] })).toEqual({ kind: "vote" });
    // can_vote with nobody to pick falls back to the result
    expect(mvpRowState({ ...none, can_vote: true })).toEqual({ kind: "none" });
    const tallies = [{ name: "A B.", votes: 3, is_winner: true }];
    expect(mvpRowState({ ...none, tallies })).toEqual({ kind: "result", top: { name: "A B.", votes: 3 } });
    expect(mvpRowState({ ...none, tallies, my_vote: "C D." })).toEqual({ kind: "voted", name: "C D.", top: { name: "A B.", votes: 3 } });
  });

  it("words the vote count and the sign-in link", () => {
    expect(votesLabel(1)).toBe("1 vote");
    expect(votesLabel(2)).toBe("2 votes");
    expect(liveSignInHref("abc-123")).toBe("/login?next=%2Flive%2Fabc-123");
  });

  it("uses no em dash anywhere in the new web MVP files", async () => {
    const fs = await import("node:fs");
    for (const f of ["lib/tournament/mvpWeb.ts", "app/live/[id]/MvpVote.tsx", "app/live/[id]/LiveClient.tsx"]) {
      expect(fs.readFileSync(f, "utf8")).not.toContain("\u2014");
    }
  });
});
