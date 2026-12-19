/**
 * The shape of a tournament as pure functions: how many teams, how the groups split, and how the group matches are laid out in rounds.
 * No database and no React, so the routes, the admin screen and the tests share it.
 *
 * Settings (all optional, all read defensively, so the code works before any migration is applied):
 *   max_teams       8 to 16, default 12                 (column already exists)
 *   group_layout    "7,7"      the number of teams in each group; empty = the default for the team count
 *   group_meetings  1 or 2     how many times each pair in a group plays; default 1
 *   group_fields    1 to 8     fields used at once PER GROUP; default 2
 */

export const MIN_TOURNAMENT_TEAMS = 8;
export const MAX_TOURNAMENT_TEAMS = 16;
export const DEFAULT_MAX_TEAMS = 12;
export const DEFAULT_GROUP_MEETINGS = 1;
export const DEFAULT_GROUP_FIELDS = 2;
export const MIN_GROUP_SIZE = 3;
export const MAX_GROUP_SIZE = 8;
export const MAX_GROUPS = 4;
export const GROUP_NAMES = ["A", "B", "C", "D"] as const;

/** 2 groups: semi-finals and final. 3 groups: 6 teams, quarter-final stage with two byes. 4 groups: 8 teams, quarter-finals. */
const DEFAULT_SIZES: Record<number, number[]> = {
  8: [4, 4],
  9: [3, 3, 3],
  10: [5, 5],
  11: [4, 4, 3],
  12: [4, 4, 4],
  13: [7, 6],
  14: [7, 7],
  15: [5, 5, 5],
  16: [4, 4, 4, 4],
};

export function isSupportedTeamCount(n: number): boolean {
  return Number.isInteger(n) && n >= MIN_TOURNAMENT_TEAMS && n <= MAX_TOURNAMENT_TEAMS;
}

export function defaultGroupSizes(teamCount: number): number[] | null {
  const d = DEFAULT_SIZES[teamCount];
  return d ? [...d] : null;
}

/** "7,7" -> [7, 7]. Null for anything that is not a list of whole numbers. */
export function parseGroupLayout(raw: unknown): number[] | null {
  if (raw == null) return null;
  if (Array.isArray(raw)) {
    const nums = raw.map((v) => Number(v));
    return nums.length && nums.every((n) => Number.isInteger(n) && n > 0) ? nums : null;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (!/^\d+(\s*,\s*\d+)*$/.test(s)) return null;
  return s.split(",").map((p) => Number(p.trim()));
}

export function groupLayoutText(sizes: readonly number[]): string {
  return sizes.join(",");
}

/** Null when the layout can be played for this many teams, otherwise a plain sentence saying why not. */
export function validateGroupSizes(sizes: readonly number[], teamCount: number): string | null {
  if (!isSupportedTeamCount(teamCount)) return `A tournament needs ${MIN_TOURNAMENT_TEAMS} to ${MAX_TOURNAMENT_TEAMS} teams, not ${teamCount}.`;
  if (sizes.length < 2 || sizes.length > MAX_GROUPS) return `Use 2 to ${MAX_GROUPS} groups.`;
  if (sizes.some((s) => !Number.isInteger(s) || s < MIN_GROUP_SIZE || s > MAX_GROUP_SIZE)) {
    return `Each group needs ${MIN_GROUP_SIZE} to ${MAX_GROUP_SIZE} teams.`;
  }
  const total = sizes.reduce((a, b) => a + b, 0);
  if (total !== teamCount) return `The groups add up to ${total} teams but ${teamCount} teams are playing.`;
  return null;
}

export function parseMeetings(raw: unknown): 1 | 2 {
  return Number(raw) === 2 ? 2 : 1;
}

export function parseFields(raw: unknown): number {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= 1 && n <= 8 ? n : DEFAULT_GROUP_FIELDS;
}

export type GroupPair = [string, string];
export type ScheduledRound = { round: number; pairs: GroupPair[] };

/**
 * Lays one group's matches out in rounds: no team plays twice in a round and a round never holds more than `fields` matches.
 * With 2 meetings, every pair plays again with the home and away sides swapped, after the first meeting is finished.
 * 7 teams, 1 meeting, 2 fields: 21 matches in 11 rounds (the least possible).
 */
export function scheduleGroup(teamIds: readonly string[], fields: number, meetings: 1 | 2 = 1): ScheduledRound[] {
  const rounds: ScheduledRound[] = [];
  const legs: GroupPair[][] = [];
  const first: GroupPair[] = [];
  for (let i = 0; i < teamIds.length; i++) for (let j = i + 1; j < teamIds.length; j++) first.push([teamIds[i]!, teamIds[j]!]);
  legs.push(first);
  if (meetings === 2) legs.push(first.map(([a, b]) => [b, a] as GroupPair));

  const perRound = Math.max(1, Math.min(fields, Math.floor(teamIds.length / 2)));
  let n = 0;
  for (const leg of legs) {
    for (const pairs of packLeg(teamIds, leg, perRound, leg !== first)) rounds.push({ round: ++n, pairs });
  }
  return rounds;
}

/** The classic circle method: every round is a full set of matches and nobody waits twice. The least possible number of rounds. */
function circleRounds(teamIds: readonly string[], swap: boolean): GroupPair[][] {
  const ids: (string | null)[] = [...teamIds];
  if (ids.length % 2 === 1) ids.push(null); // a gap: whoever meets it rests
  const n = ids.length;
  const rounds: GroupPair[][] = [];
  for (let r = 0; r < n - 1; r++) {
    const pairs: GroupPair[] = [];
    for (let i = 0; i < n / 2; i++) {
      const a = ids[i];
      const b = ids[n - 1 - i];
      if (a == null || b == null) continue;
      pairs.push(swap ? [b, a] : [a, b]);
    }
    rounds.push(pairs);
    ids.splice(1, 0, ids.pop() as string | null);
  }
  return rounds;
}

function packLeg(teamIds: readonly string[], pairs: readonly GroupPair[], perRound: number, swap = false): GroupPair[][] {
  if (perRound >= Math.floor(teamIds.length / 2)) return circleRounds(teamIds, swap);
  const remaining = new Set(pairs.map((_, i) => i));
  const left = new Map<string, number>(teamIds.map((t) => [t, 0]));
  for (const [a, b] of pairs) {
    left.set(a, (left.get(a) ?? 0) + 1);
    left.set(b, (left.get(b) ?? 0) + 1);
  }
  const lastPlayed = new Map<string, number>(teamIds.map((t) => [t, -1]));
  const out: GroupPair[][] = [];
  let round = 0;
  while (remaining.size) {
    const busy = new Set<string>();
    const chosen: GroupPair[] = [];
    // Teams with the most matches still to play go first, then teams that have waited longest, so nobody is left with a long tail.
    const order = [...remaining].sort((x, y) => {
      const [xa, xb] = pairs[x]!;
      const [ya, yb] = pairs[y]!;
      const lx = Math.max(left.get(xa)!, left.get(xb)!) * 100 + left.get(xa)! + left.get(xb)!;
      const ly = Math.max(left.get(ya)!, left.get(yb)!) * 100 + left.get(ya)! + left.get(yb)!;
      if (lx !== ly) return ly - lx;
      const wx = round - Math.max(lastPlayed.get(xa)!, lastPlayed.get(xb)!);
      const wy = round - Math.max(lastPlayed.get(ya)!, lastPlayed.get(yb)!);
      return wy - wx || x - y;
    });
    for (const idx of order) {
      if (chosen.length >= perRound) break;
      const [a, b] = pairs[idx]!;
      if (busy.has(a) || busy.has(b)) continue;
      busy.add(a);
      busy.add(b);
      chosen.push([a, b]);
      remaining.delete(idx);
      left.set(a, left.get(a)! - 1);
      left.set(b, left.get(b)! - 1);
      lastPlayed.set(a, round);
      lastPlayed.set(b, round);
    }
    out.push(chosen);
    round += 1;
  }
  return out;
}

export type FormatPlan = {
  teamCount: number;
  groups: { name: string; teams: number; matches: number; rounds: number }[];
  groupMatches: number;
  /** Rounds of the group stage: groups play at the same time, so this is the longest group. */
  groupRounds: number;
  knockout: { stage: "qf" | "sf" | "final"; label: string; matches: number }[];
  knockoutMatches: number;
  teamsAdvancing: number;
};

export function knockoutShape(groupCount: number): FormatPlan["knockout"] {
  if (groupCount === 2) return [{ stage: "sf", label: "Semi-finals", matches: 2 }, { stage: "final", label: "Final", matches: 1 }];
  if (groupCount === 3 || groupCount === 1) {
    // 6 teams (3 groups: two winners-and-runners-up sets; 1 group: the top 6 of one table). Two byes are stored as quarter-final rows with no opponent, so the stage names stay qf, sf and final.
    return [{ stage: "qf", label: "Quarter-finals (2 matches, 2 byes)", matches: 2 }, { stage: "sf", label: "Semi-finals", matches: 2 }, { stage: "final", label: "Final", matches: 1 }];
  }
  return [{ stage: "qf", label: "Quarter-finals", matches: 4 }, { stage: "sf", label: "Semi-finals", matches: 2 }, { stage: "final", label: "Final", matches: 1 }];
}

/** What a layout comes to, shown to the admin BEFORE they confirm. */
export function planFormat(sizes: readonly number[], fields: number, meetings: 1 | 2): FormatPlan {
  const groups = sizes.map((size, i) => {
    const ids = Array.from({ length: size }, (_, k) => `${i}-${k}`);
    const rounds = scheduleGroup(ids, fields, meetings);
    return { name: GROUP_NAMES[i] ?? String(i + 1), teams: size, matches: rounds.reduce((s, r) => s + r.pairs.length, 0), rounds: rounds.length };
  });
  const knockout = knockoutShape(sizes.length);
  return {
    teamCount: sizes.reduce((a, b) => a + b, 0),
    groups,
    groupMatches: groups.reduce((s, g) => s + g.matches, 0),
    groupRounds: Math.max(0, ...groups.map((g) => g.rounds)),
    knockout,
    knockoutMatches: knockout.reduce((s, k) => s + k.matches, 0),
    teamsAdvancing: sizes.length * 2,
  };
}

export type ScheduledGroupMatch = { group: number; round: number; team_a_id: string; team_b_id: string };

/** Every group's matches in playing order: round by round, groups side by side. match_number follows this order. */
export function scheduleAllGroups(groups: readonly (readonly string[])[], fields: number, meetings: 1 | 2 = 1): ScheduledGroupMatch[] {
  const per = groups.map((ids) => scheduleGroup(ids, fields, meetings));
  const rounds = Math.max(0, ...per.map((r) => r.length));
  const out: ScheduledGroupMatch[] = [];
  for (let r = 0; r < rounds; r++) {
    per.forEach((rs, g) => {
      for (const [a, b] of rs[r]?.pairs ?? []) out.push({ group: g, round: r + 1, team_a_id: a, team_b_id: b });
    });
  }
  return out;
}
