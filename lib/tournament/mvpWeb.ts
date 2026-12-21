/**
 * Match MVP voting on the web live page. Pure helpers, no React and no network, so the tests can run them directly.
 * The rules mirror the app (mobile/app/tournament-bracket-view.tsx) and the server (app/api/tournament/mvp-vote/route.ts):
 * a match is open for MVP votes once it has two teams and both scores. Who may vote is decided only by the server.
 */

export type MvpTally = { name: string; votes: number; is_winner: boolean };

export type MvpInfo = {
  tallies: MvpTally[];
  my_vote: string | null;
  can_vote: boolean;
  eligible_players: string[];
};

type VotableMatch = {
  team_b_id: string | null;
  is_bye: boolean;
  score_a: number | null;
  score_b: number | null;
};

/** True when the match has two teams and a logged score, the same test the server uses. */
export function matchIsMvpVotable(m: VotableMatch): boolean {
  if (!m.team_b_id || m.is_bye) return false;
  return m.score_a !== null && m.score_b !== null;
}

/** Reads the server answer defensively. Returns null when it is not an object. */
export function parseMvpResponse(json: unknown): MvpInfo | null {
  if (!json || typeof json !== "object") return null;
  const o = json as Record<string, unknown>;
  const tallies: MvpTally[] = [];
  if (Array.isArray(o.tallies)) {
    for (const x of o.tallies) {
      if (!x || typeof x !== "object") continue;
      const r = x as Record<string, unknown>;
      const name = typeof r.name === "string" ? r.name.trim() : "";
      const votes = Number(r.votes);
      if (!name || !Number.isFinite(votes) || votes < 0) continue;
      tallies.push({ name, votes: Math.trunc(votes), is_winner: r.is_winner === true });
    }
  }
  const my_vote = typeof o.my_vote === "string" && o.my_vote.trim() ? o.my_vote.trim() : null;
  const can_vote = o.can_vote === true;
  const eligible_players: string[] = [];
  if (Array.isArray(o.eligible_players)) {
    for (const x of o.eligible_players) {
      if (typeof x === "string" && x.trim()) eligible_players.push(x.trim());
    }
  }
  return { tallies, my_vote, can_vote, eligible_players };
}

/** The player to show as the match MVP: the leader, or the first of a tie. Null when nobody has votes. */
export function topMvp(tallies: readonly MvpTally[]): { name: string; votes: number } | null {
  if (!tallies.length) return null;
  const lead = tallies.find((t) => t.is_winner) ?? tallies[0]!;
  return { name: lead.name, votes: lead.votes };
}

/** What the small MVP row under a finished match says. */
export type MvpRowState =
  | { kind: "vote" }
  | { kind: "voted"; name: string; top: { name: string; votes: number } | null }
  | { kind: "result"; top: { name: string; votes: number } }
  | { kind: "none" };

export function mvpRowState(info: MvpInfo): MvpRowState {
  if (info.can_vote && info.eligible_players.length > 0) return { kind: "vote" };
  const top = topMvp(info.tallies);
  if (info.my_vote) return { kind: "voted", name: info.my_vote, top };
  if (top) return { kind: "result", top };
  return { kind: "none" };
}

export function votesLabel(n: number): string {
  return `${n} ${n === 1 ? "vote" : "votes"}`;
}

/** Where the sign-in page sends a player back to after login. Only ever our own live page. */
export function liveSignInHref(tournamentId: string): string {
  return `/login?next=${encodeURIComponent(`/live/${tournamentId}`)}`;
}
