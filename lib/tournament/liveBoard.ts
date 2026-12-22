import type { SupabaseClient } from "@supabase/supabase-js";
import { upcomingSlots } from "@/lib/tournament/bracketLogic";
import { publicPersonName } from "@/lib/tournament/displayNames";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { publicMatch, type PublicMatch, type PublicSlot } from "@/lib/tournament/publicBracket";
import { rankedStandings } from "@/lib/tournament/rankedStandings";
import { loadTiebreakRule } from "@/lib/tournament/tiebreakSetting";
import type { TiebreakRule } from "@/lib/tournament/tiebreak";

/**
 * The public live page (/live/<tournament id>): a schedule per team, the table, the knockout bracket and the top scorers, with no login.
 *
 * Because anyone holding the link can read it, every object is built field by field from an allow-list. What leaves the server: the
 * tournament's title and start time, team names, match times, fields and scores, the table, the knockout slots and goal counts under
 * "First L." names. Never a roster, a seed, a rating, a team average, a contact detail, a payment field or an email.
 */

export type LiveTeam = { id: string; name: string };
export type LiveMatch = PublicMatch & { field_number: number | null };
export type LiveStandingRow = {
  group_id: string;
  team_id: string;
  rank: number;
  played: number;
  wins: number;
  draws: number;
  losses: number;
  goals_for: number;
  goals_against: number;
  goal_difference: number;
  points: number;
  /** Set only for a team whose place was settled by a tiebreaker, e.g. "Level on points. Settled by goals scored." */
  note: string | null;
};
export type LiveScorer = { name: string; goals: number; rank: number };
/** Match-MVP votes added up across the whole tournament, under "First L." names. Counts only: nobody can see who voted. */
export type LiveMvpLeader = { name: string; votes: number; rank: number };

export type LiveBoard = {
  tournament: { title: string; start_at: string | null; finished: boolean; tiebreak: TiebreakRule };
  teams: LiveTeam[];
  matches: LiveMatch[];
  standings: LiveStandingRow[];
  upcoming: PublicSlot[];
  top_scorers: LiveScorer[];
  mvp_leaders: LiveMvpLeader[];
  /** ISO time the server built this, so the page can say how fresh it is. */
  updated_at: string;
};

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v : null);
const int = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
};
const intOrNull = (v: unknown): number | null => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Math.trunc(Number(v)));

export type LiveBoardInput = {
  tournament: Raw;
  tiebreak: TiebreakRule;
  captains: readonly Raw[];
  matches: readonly Raw[];
  members: readonly Raw[];
  goals: readonly Raw[];
  /** Rows of tournament_mvp_votes (only voted_for_name is read). Optional: a failed read leaves the list empty, never the page. */
  mvpVotes?: readonly Raw[];
  finished: boolean;
};

export function buildLiveBoard(input: LiveBoardInput, now: Date = new Date()): LiveBoard {
  const teams: LiveTeam[] = input.captains.map((c) => ({ id: String(c.id), name: str(c.team_name)?.trim() || "Team" }));
  const teamIds = new Set(teams.map((t) => t.id));

  const matches: LiveMatch[] = input.matches.map((row) => ({ ...publicMatch(row), field_number: intOrNull(row.field_number) }));

  const ranked = rankedStandings(input.tiebreak, [...input.members], [...input.matches]);
  const byKey = new Map(input.members.map((m) => [`${String(m.group_id)}|${String(m.team_id)}`, m]));
  const standings: LiveStandingRow[] = ranked
    .filter((r) => teamIds.has(r.team_id))
    .map((r) => {
      const m: Raw = byKey.get(`${r.group_id}|${r.team_id}`) ?? {};
      const wins = int(m.wins);
      const draws = int(m.draws);
      const losses = int(m.losses);
      const goals_for = int(m.goals_for);
      const goals_against = int(m.goals_against);
      return {
        group_id: r.group_id,
        team_id: r.team_id,
        rank: r.rank,
        played: wins + draws + losses,
        wins,
        draws,
        losses,
        goals_for,
        goals_against,
        goal_difference: int(m.goal_difference),
        points: int(m.points),
        note: r.note,
      };
    });

  const counts = new Map<string, number>();
  for (const g of input.goals) {
    if (g.is_own_goal === true) continue;
    const name = typeof g.scorer_name === "string" && g.scorer_name.trim() ? publicPersonName(g.scorer_name) : "";
    if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const top_scorers: LiveScorer[] = [...counts.entries()]
    .map(([name, goals]) => ({ name, goals }))
    .sort((a, b) => b.goals - a.goals || a.name.localeCompare(b.name))
    .slice(0, 20)
    .map((s, i) => ({ ...s, rank: i + 1 }));

  const voteCounts = new Map<string, number>();
  for (const v of input.mvpVotes ?? []) {
    const name = typeof v.voted_for_name === "string" && v.voted_for_name.trim() ? publicPersonName(v.voted_for_name) : "";
    if (name) voteCounts.set(name, (voteCounts.get(name) ?? 0) + 1);
  }
  const mvp_leaders: LiveMvpLeader[] = [...voteCounts.entries()]
    .map(([name, votes]) => ({ name, votes }))
    .sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name))
    .slice(0, 20)
    .map((s, i) => ({ ...s, rank: i + 1 }));

  const upcoming: PublicSlot[] = upcomingSlots(matches).map((s) => ({
    id: `slot:${s.stage}:${s.slot}`,
    stage: s.stage,
    slot: s.slot,
    team_a_id: s.team_a_id,
    team_b_id: s.team_b_id,
    label_a: s.label_a,
    label_b: s.label_b,
    is_bye: s.is_bye,
  }));

  return {
    tournament: {
      title: str(input.tournament.title)?.trim() || "Tournament",
      start_at: str(input.tournament.start_at),
      finished: input.finished,
      tiebreak: input.tiebreak,
    },
    teams,
    matches,
    standings,
    upcoming,
    top_scorers,
    mvp_leaders,
    updated_at: now.toISOString(),
  };
}

type DbResult<T> = { data: T | null; error: { message: string } | null };

/** Loads the public live board for one tournament. "not_found" when the id matches no tournament. */
export async function loadLiveBoard(
  admin: SupabaseClient,
  tournamentId: string,
): Promise<{ ok: true; board: LiveBoard } | { ok: false; error: string; notFound?: boolean }> {
  const t = (await admin.from("tournaments").select("*").eq("id", tournamentId).maybeSingle()) as DbResult<Raw>;
  if (t.error) return { ok: false, error: t.error.message };
  if (!t.data) return { ok: false, error: "This tournament is not available.", notFound: true };

  const [teamsRes, matchesRes, membersRes, goalsRes] = (await Promise.all([
    admin.from("tournament_captains").select("id, team_name").eq("tournament_id", tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]),
    admin.from("tournament_matches").select("*").eq("tournament_id", tournamentId).order("match_number", { ascending: true }),
    admin.from("tournament_group_members").select("*").eq("tournament_id", tournamentId),
    admin.from("tournament_match_goals").select("scorer_name, is_own_goal").eq("tournament_id", tournamentId),
  ])) as [DbResult<Raw[]>, DbResult<Raw[]>, DbResult<Raw[]>, DbResult<Raw[]>];
  for (const r of [teamsRes, matchesRes, membersRes, goalsRes]) if (r.error) return { ok: false, error: r.error.message };

  const tb = await loadTiebreakRule(admin, tournamentId);
  const matches = matchesRes.data ?? [];

  // MVP votes are an extra: if this read fails the live page still loads, just without the MVP list.
  const matchIds = matches.map((m) => String(m.id)).filter(Boolean);
  let mvpVotes: Raw[] = [];
  if (matchIds.length) {
    const vr = (await admin.from("tournament_mvp_votes").select("voted_for_name").in("match_id", matchIds)) as DbResult<Raw[]>;
    if (!vr.error) mvpVotes = vr.data ?? [];
  }
  const finalDone = matches.some((m) => String(m.stage) === "final" && m.completed_at != null && m.is_bye !== true);

  return {
    ok: true,
    board: buildLiveBoard({
      tournament: t.data,
      tiebreak: tb.rule,
      captains: teamsRes.data ?? [],
      matches,
      members: membersRes.data ?? [],
      goals: goalsRes.data ?? [],
      mvpVotes,
      finished: finalDone,
    }),
  };
}
