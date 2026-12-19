/**
 * Import of a hand-made group schedule: lines of "time, field, team A, team B". Pure functions: no database, no React.
 *
 * Team names are matched to the tournament's approved teams by their name only (capital letters, extra spaces and curly quotes do not
 * matter). A name that does not match is REPORTED and never guessed or corrected. The schedule is refused, as a whole, when anything is
 * wrong, and every problem is listed with its line number so it can be fixed in one go.
 */

export const MAX_SCHEDULE_LINES = 300;
export const MAX_FIELDS = 8;
/** The most problems listed in one reply; the count of the rest is still given. */
export const MAX_PROBLEMS_LISTED = 25;

export type ScheduleLine = { line: number; time: string; minutes: number; field: number; nameA: string; nameB: string };
export type ScheduleTeam = { id: string; name: string };

export type ImportedMatch = {
  /** 1, 2, 3... in time order, then field order. */
  match_number: number;
  /** Which time slot this is, from 1: matches at the same time share a slot. */
  slot: number;
  /** "10:00", Eastern. */
  time: string;
  field: number;
  team_a_id: string;
  team_b_id: string;
};

export type ScheduleSummary = {
  matches: number;
  slots: number;
  fields: number;
  teams: number;
  /** Games per team: the least and the most. Equal when the schedule is fair. */
  games_min: number;
  games_max: number;
  /** Different opponents per team: the least and the most. */
  opponents_min: number;
  opponents_max: number;
  first_time: string | null;
  last_time: string | null;
};

export type ScheduleReport = {
  ok: boolean;
  problems: string[];
  /** Names in the text that match no approved team. */
  unmatched_names: string[];
  /** Approved teams that appear nowhere in the text. */
  teams_missing: string[];
  warnings: string[];
  matches: ImportedMatch[];
  summary: ScheduleSummary | null;
  /** Everything beyond MAX_PROBLEMS_LISTED. */
  more_problems: number;
};

/** For matching: lower case, curly quotes straight, any run of spaces one space. */
export function normalizeTeamName(raw: string): string {
  return raw
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”„″]/g, '"')
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** "10:00", "9:30", "10:00 am", "1:05 PM" -> minutes since midnight, or null. */
export function parseClock(raw: string): number | null {
  const m = /^(\d{1,2}):(\d{2})\s*([ap]\.?m\.?)?$/i.exec(raw.trim());
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2]);
  if (min > 59) return null;
  const ap = m[3]?.[0]?.toLowerCase();
  if (ap) {
    if (h < 1 || h > 12) return null;
    if (ap === "p" && h !== 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
  } else if (h > 23) {
    return null;
  }
  return h * 60 + min;
}

export const clockText = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

const HEADER = /^time\s*[,\t]\s*field/i;

/** Splits the text into lines. Blank lines, "#" comment lines and one header line ("time, field, ...") are skipped. */
export function parseScheduleText(text: string): { lines: ScheduleLine[]; problems: string[] } {
  const lines: ScheduleLine[] = [];
  const problems: string[] = [];
  const raw = String(text ?? "").split(/\r\n|\r|\n/);
  if (raw.length > MAX_SCHEDULE_LINES) return { lines, problems: [`The schedule has more than ${MAX_SCHEDULE_LINES} lines. Check that it is the right text.`] };
  raw.forEach((original, i) => {
    const line = i + 1;
    const s = original.trim();
    if (!s || s.startsWith("#") || HEADER.test(s)) return;
    const parts = (s.includes("\t") ? s.split("\t") : s.split(",")).map((p) => p.trim());
    if (parts.length !== 4) {
      problems.push(`Line ${line}: write it as time, field, team A, team B (4 parts separated by commas). A team name cannot contain a comma.`);
      return;
    }
    const [time, fieldRaw, nameA, nameB] = parts as [string, string, string, string];
    const minutes = parseClock(time);
    if (minutes == null) {
      problems.push(`Line ${line}: "${time}" is not a time. Use 10:00 or 10:00 AM.`);
      return;
    }
    if (!/^\d{1,2}$/.test(fieldRaw) || Number(fieldRaw) < 1 || Number(fieldRaw) > MAX_FIELDS) {
      problems.push(`Line ${line}: the field must be a whole number from 1 to ${MAX_FIELDS}, not "${fieldRaw}".`);
      return;
    }
    if (!nameA || !nameB) {
      problems.push(`Line ${line}: both team names are needed.`);
      return;
    }
    lines.push({ line, time: clockText(minutes), minutes, field: Number(fieldRaw), nameA, nameB });
  });
  return { lines, problems };
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Checks the lines against the approved teams and builds the matches. A team may play at most once in a slot, a field may hold at most one
 * game in a slot, and every pair may meet at most once. Never changes a name: an unknown or ambiguous name is a problem, full stop.
 */
export function planGroupSchedule(text: string, teams: readonly ScheduleTeam[]): ScheduleReport {
  const parsed = parseScheduleText(text);
  const problems = [...parsed.problems];
  const warnings: string[] = [];

  const byName = new Map<string, ScheduleTeam[]>();
  for (const t of teams) {
    const key = normalizeTeamName(t.name);
    byName.set(key, [...(byName.get(key) ?? []), t]);
  }

  const unmatched: string[] = [];
  const resolve = (name: string, line: number): ScheduleTeam | null => {
    const hit = byName.get(normalizeTeamName(name));
    if (!hit) {
      if (!unmatched.includes(name)) unmatched.push(name);
      problems.push(`Line ${line}: "${name}" does not match any approved team. Nothing was guessed.`);
      return null;
    }
    if (hit.length > 1) {
      problems.push(`Line ${line}: "${name}" matches ${hit.length} approved teams with the same name. Rename one of them first.`);
      return null;
    }
    return hit[0]!;
  };

  type Resolved = ScheduleLine & { a: ScheduleTeam; b: ScheduleTeam };
  const resolved: Resolved[] = [];
  for (const l of parsed.lines) {
    const a = resolve(l.nameA, l.line);
    const b = resolve(l.nameB, l.line);
    if (!a || !b) continue;
    if (a.id === b.id) {
      problems.push(`Line ${l.line}: ${a.name} cannot play itself.`);
      continue;
    }
    resolved.push({ ...l, a, b });
  }

  // Slot rules and the "every pair once" rule, over the lines that resolved.
  const teamInSlot = new Map<string, number>();
  const fieldInSlot = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  const accepted: Resolved[] = [];
  for (const l of resolved) {
    let bad = false;
    for (const t of [l.a, l.b]) {
      const key = `${l.minutes}|${t.id}`;
      const earlier = teamInSlot.get(key);
      if (earlier != null) {
        problems.push(`Line ${l.line}: ${t.name} is already playing at ${l.time} (line ${earlier}).`);
        bad = true;
      }
    }
    const fKey = `${l.minutes}|${l.field}`;
    const fEarlier = fieldInSlot.get(fKey);
    if (fEarlier != null) {
      problems.push(`Line ${l.line}: field ${l.field} is already used at ${l.time} (line ${fEarlier}).`);
      bad = true;
    }
    const pKey = pairKey(l.a.id, l.b.id);
    const pEarlier = pairSeen.get(pKey);
    if (pEarlier != null) {
      problems.push(`Line ${l.line}: ${l.a.name} v ${l.b.name} is already in the schedule (line ${pEarlier}). Each pair plays once.`);
      bad = true;
    }
    if (bad) continue;
    teamInSlot.set(`${l.minutes}|${l.a.id}`, l.line);
    teamInSlot.set(`${l.minutes}|${l.b.id}`, l.line);
    fieldInSlot.set(fKey, l.line);
    pairSeen.set(pKey, l.line);
    accepted.push(l);
  }

  const used = new Set<string>();
  for (const l of accepted) {
    used.add(l.a.id);
    used.add(l.b.id);
  }
  const teams_missing = teams.filter((t) => !used.has(t.id)).map((t) => t.name);
  if (!parsed.lines.length && !problems.length) problems.push("The schedule is empty. Paste one line per match: time, field, team A, team B.");
  if (teams_missing.length && accepted.length) {
    problems.push(`These approved teams are not in the schedule: ${teams_missing.join(", ")}. Every approved team needs matches.`);
  }

  // Order: time, then field. match_number and slot follow it.
  const ordered = [...accepted].sort((x, y) => x.minutes - y.minutes || x.field - y.field || x.line - y.line);
  const slotOf = new Map<number, number>();
  for (const m of ordered.map((o) => o.minutes)) if (!slotOf.has(m)) slotOf.set(m, slotOf.size + 1);
  const matches: ImportedMatch[] = ordered.map((l, i) => ({
    match_number: i + 1,
    slot: slotOf.get(l.minutes)!,
    time: l.time,
    field: l.field,
    team_a_id: l.a.id,
    team_b_id: l.b.id,
  }));

  const games = new Map<string, number>();
  const opponents = new Map<string, Set<string>>();
  for (const m of matches) {
    for (const [x, y] of [[m.team_a_id, m.team_b_id], [m.team_b_id, m.team_a_id]] as const) {
      games.set(x, (games.get(x) ?? 0) + 1);
      opponents.set(x, (opponents.get(x) ?? new Set()).add(y));
    }
  }
  const g = [...games.values()];
  const o = [...opponents.values()].map((s) => s.size);
  const summary: ScheduleSummary | null = matches.length
    ? {
        matches: matches.length,
        slots: slotOf.size,
        fields: new Set(matches.map((m) => m.field)).size,
        teams: games.size,
        games_min: Math.min(...g),
        games_max: Math.max(...g),
        opponents_min: Math.min(...o),
        opponents_max: Math.max(...o),
        first_time: matches[0]!.time,
        last_time: matches[matches.length - 1]!.time,
      }
    : null;
  if (summary && summary.games_min !== summary.games_max) {
    warnings.push(`Teams play different numbers of games (${summary.games_min} to ${summary.games_max}). The table is ranked on points, so check this is what you want.`);
  }

  return {
    ok: problems.length === 0 && matches.length > 0,
    problems: problems.slice(0, MAX_PROBLEMS_LISTED),
    more_problems: Math.max(0, problems.length - MAX_PROBLEMS_LISTED),
    unmatched_names: unmatched,
    teams_missing,
    warnings,
    matches,
    summary,
  };
}
