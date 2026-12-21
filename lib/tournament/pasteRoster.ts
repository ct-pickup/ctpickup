import { effectiveRosterCap } from "@/lib/tournament/rosterCap";
import { fullPersonName } from "@/lib/tournament/displayNames";
import type { PanelTeam } from "@/lib/tournament/adminTeamRoster";

/**
 * Paste roster (ADMIN only): the pure part. Parse pasted text ("Team name" line, then one player per line, repeated), match each player to an
 * account by first and last name, and say what would happen to every line. Nothing here touches a database.
 *
 * Rules: a team name must match a team of the tournament EXACTLY (spaces collapsed); a name that does not match is reported, never guessed.
 * A player is matched by first and last name, ignoring letter case, extra spaces and accents, with the common first-name short forms. Several
 * accounts for one name is never resolved automatically.
 */

export const MAX_PASTE_CHARS = 20000;
export const MAX_PASTE_LINES = 400;

export type PasteStatus =
  | "will_add"
  | "already_on_team"
  | "listed_twice"
  | "no_account"
  | "several_accounts"
  | "one_name"
  | "other_team"
  | "roster_full"
  | "team_closed"
  | "team_not_found"
  | "team_ambiguous";

export type ProfileLite = { id: string; first_name: string | null; last_name: string | null; username: string | null };
export type Candidate = { user_id: string; name: string; username: string };

export type PasteLine = { line: number; typed: string; first: string; last: string; oneName: boolean };
export type PasteBlock = { headerLine: number; header: string; players: PasteLine[] };
export type PasteRow = {
  line: number;
  team: string;
  typed: string;
  status: PasteStatus;
  user_id?: string;
  name?: string;
  username?: string;
  captain_id?: string;
  other_team?: string;
  candidates?: Candidate[];
  suggestions?: Candidate[];
  note?: string;
};
export type PastePreview = {
  rows: PasteRow[];
  available_teams: string[];
  unknown_teams: string[];
  counts: Record<PasteStatus, number>;
  will_add: number;
};

const STATUSES: PasteStatus[] = ["will_add", "already_on_team", "listed_twice", "no_account", "several_accounts", "one_name", "other_team", "roster_full", "team_closed", "team_not_found", "team_ambiguous"];
export const emptyCounts = (): Record<PasteStatus, number> => Object.fromEntries(STATUSES.map((s) => [s, 0])) as Record<PasteStatus, number>;

export const collapse = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim();

/** Letters only, lower case, accents removed: "Chávez" -> "chavez". */
export function normalizeName(s: unknown): string {
  return String(s ?? "").normalize("NFD").replace(/\p{M}+/gu, "").toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, " ").replace(/\s+/g, " ").trim();
}
const compact = (s: unknown) => normalizeName(s).replace(/ /g, "");

/** Short forms that mean the same first name. JP stays JP. */
const NICKNAME_GROUPS: string[][] = [
  ["sam", "samuel"],
  ["mo", "mohammed"],
  ["matt", "matthew", "mathew"],
  ["josh", "joshua"],
  ["tony", "antony", "anthony"],
  ["danny", "daniel"],
  ["nick", "nicolas"],
  ["will", "william"],
  ["joey", "joseph"],
  ["gabe", "gabriel"],
  ["nate", "nathan"],
  ["tommy", "thomas"],
  ["jack", "john"],
];
const GROUP_OF = new Map<string, string>(NICKNAME_GROUPS.flatMap((g) => g.map((n) => [n, g[0]!] as [string, string])));
export const firstKey = (s: unknown) => {
  const c = compact(s);
  return GROUP_OF.get(c) ?? c;
};

function distance(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length]!;
}

/** One player line -> first name and last name. A quoted nickname ("Tony") and a (note) are dropped; a leading bullet or number too. */
export function parsePlayerLine(raw: string, line: number): PasteLine {
  const cleaned = collapse(
    String(raw ?? "")
      .replace(/^\s*(?:[-*\u2022]|\d+[.)])\s+/, "")
      .replace(/["\u201C\u201D][^"\u201C\u201D]*["\u201C\u201D]/g, " ")
      .replace(/\([^)]*\)/g, " "),
  );
  const parts = cleaned.split(" ").filter(Boolean);
  return { line, typed: collapse(raw), first: parts[0] ?? "", last: parts.slice(1).join(" "), oneName: parts.length < 2 };
}

/**
 * Split the text into team blocks. A line is a team name when it matches a team of the tournament exactly, or when it is the first line of the
 * text or the first line after a blank line (then an unmatched one is reported as an unknown team, never guessed).
 */
export function parsePaste(text: string, teamNames: string[]): { blocks: PasteBlock[]; error?: string } {
  const src = String(text ?? "");
  if (src.length > MAX_PASTE_CHARS) return { blocks: [], error: "That is too much text. Paste fewer teams at a time." };
  const lines = src.split(/\r?\n/);
  if (lines.length > MAX_PASTE_LINES) return { blocks: [], error: "That is too many lines. Paste fewer teams at a time." };
  const known = new Set(teamNames.map(collapse));
  const blocks: PasteBlock[] = [];
  let cur: PasteBlock | null = null;
  let startOfBlock = true;
  lines.forEach((rawLine, i) => {
    const line = i + 1;
    const t = collapse(rawLine);
    if (!t) {
      startOfBlock = true;
      return;
    }
    if (known.has(t) || startOfBlock) {
      cur = { headerLine: line, header: t, players: [] };
      blocks.push(cur);
      startOfBlock = false;
      return;
    }
    if (!cur) return;
    (cur as PasteBlock).players.push(parsePlayerLine(rawLine, line));
  });
  return { blocks };
}

const label = (p: ProfileLite) => fullPersonName(p.first_name, p.last_name);
const cand = (p: ProfileLite): Candidate => ({ user_id: p.id, name: label(p), username: String(p.username ?? "") });

function exactMatches(profiles: ProfileLite[], first: string, last: string): ProfileLite[] {
  const fk = firstKey(first);
  const lk = compact(last);
  if (!fk || !lk) return [];
  return profiles.filter((p) => firstKey(p.first_name) === fk && compact(p.last_name) === lk);
}

/** Up to 3 accounts that look like the typed name (a letter off, or the same first name), best first. */
export function similarAccounts(profiles: ProfileLite[], first: string, last: string, exclude = new Set<string>()): Candidate[] {
  const fk = firstKey(first);
  const lk = compact(last);
  const scored: Array<{ p: ProfileLite; score: number }> = [];
  for (const p of profiles) {
    if (exclude.has(p.id)) continue;
    const pf = firstKey(p.first_name);
    const pl = compact(p.last_name);
    if (!pf && !pl) continue;
    let score = 0;
    if (lk) {
      const d = pl ? distance(lk, pl) : 9;
      if (d <= 2) score += 3 - d * 0.5;
      else if (pl && (pl.startsWith(lk) || lk.startsWith(pl))) score += 1.5;
    }
    if (fk) {
      if (pf === fk) score += 2;
      else if (pf && distance(fk, pf) <= 1) score += 1;
    }
    const u = compact(p.username);
    if (lk && u && u.includes(lk)) score += 1;
    // a one-name line needs the first name to match; a full name needs both sides to look alike
    if (!lk ? pf !== fk : score < 3) continue;
    scored.push({ p, score });
  }
  scored.sort((a, b) => b.score - a.score || label(a.p).localeCompare(label(b.p)) || a.p.id.localeCompare(b.p.id));
  return scored.slice(0, 3).map((s) => cand(s.p));
}

export type PreviewInput = { blocks: PasteBlock[]; teams: PanelTeam[]; profiles: ProfileLite[]; picks?: Record<string, string> };

/** What would happen to every pasted line. `picks` maps a line number to the account the admin chose for that line. */
export function buildPreview(input: PreviewInput): PastePreview {
  const { blocks, teams, profiles } = input;
  const picks = input.picks ?? {};
  const byId = new Map(profiles.map((p) => [p.id, p]));
  const open = teams.filter((t) => !t.closed);
  // who is already on which open team (captain, accepted or invited)
  const placed = new Map<string, { team: string; captain_id: string; status: string }>();
  for (const t of open) for (const m of t.members) placed.set(m.user_id, { team: t.team_name, captain_id: t.captain_id, status: m.status });
  const slots = new Map<string, number>(open.map((t) => [t.captain_id, Math.max(0, t.cap - t.players)]));
  const planned = new Map<string, { team: string; captain_id: string }>();
  const rows: PasteRow[] = [];
  const unknown: string[] = [];

  for (const block of blocks) {
    const hits = teams.filter((t) => collapse(t.team_name) === block.header);
    const team = hits.length === 1 ? hits[0]! : null;
    for (const p of block.players) {
      const base = { line: p.line, team: block.header, typed: p.typed };
      if (hits.length === 0) {
        rows.push({ ...base, status: "team_not_found", note: "No team has this exact name." });
        continue;
      }
      if (!team) {
        rows.push({ ...base, status: "team_ambiguous", note: "Two teams have this name." });
        continue;
      }
      if (team.closed) {
        rows.push({ ...base, status: "team_closed", captain_id: team.captain_id, note: "This team's claim is closed." });
        continue;
      }
      let user: ProfileLite | undefined;
      const pickedId = picks[String(p.line)];
      if (pickedId && byId.has(pickedId)) user = byId.get(pickedId);
      if (!user) {
        if (p.oneName) {
          rows.push({ ...base, status: "one_name", suggestions: similarAccounts(profiles, p.first, ""), note: "Only one name was given." });
          continue;
        }
        const found = exactMatches(profiles, p.first, p.last);
        if (found.length === 0) {
          rows.push({ ...base, status: "no_account", suggestions: similarAccounts(profiles, p.first, p.last) });
          continue;
        }
        if (found.length > 1) {
          rows.push({ ...base, status: "several_accounts", candidates: found.slice(0, 6).map(cand), note: "Pick the right account." });
          continue;
        }
        user = found[0]!;
      }
      const who = { user_id: user.id, name: label(user), username: String(user.username ?? ""), captain_id: team.captain_id };
      const here = placed.get(user.id);
      const plan = planned.get(user.id);
      if (here && here.captain_id === team.captain_id && here.status !== "invited") {
        rows.push({ ...base, ...who, status: "already_on_team" });
      } else if (plan && plan.captain_id === team.captain_id) {
        rows.push({ ...base, ...who, status: "listed_twice", note: "Listed twice in this paste." });
      } else if (plan) {
        rows.push({ ...base, ...who, status: "other_team", other_team: plan.team, note: `Also listed on ${plan.team} in this paste.` });
      } else if (here && here.captain_id !== team.captain_id) {
        rows.push({ ...base, ...who, status: "other_team", other_team: here.team });
      } else if (here) {
        // invited on this team: becomes accepted, no new place needed
        planned.set(user.id, { team: team.team_name, captain_id: team.captain_id });
        rows.push({ ...base, ...who, status: "will_add", note: "Invited now, will be accepted." });
      } else if ((slots.get(team.captain_id) ?? 0) <= 0) {
        rows.push({ ...base, ...who, status: "roster_full", note: `${team.team_name} is at ${effectiveRosterCap(team.cap)} players.` });
      } else {
        slots.set(team.captain_id, (slots.get(team.captain_id) ?? 0) - 1);
        planned.set(user.id, { team: team.team_name, captain_id: team.captain_id });
        rows.push({ ...base, ...who, status: "will_add" });
      }
    }
    if (hits.length === 0 && !unknown.includes(block.header)) unknown.push(block.header);
  }
  const counts = emptyCounts();
  for (const r of rows) counts[r.status]++;
  return { rows, available_teams: teams.map((t) => t.team_name), unknown_teams: unknown, counts, will_add: counts.will_add };
}

export const STATUS_LABEL: Record<PasteStatus, string> = {
  will_add: "Will be added",
  already_on_team: "Already on this team",
  listed_twice: "Listed twice",
  no_account: "No account found",
  several_accounts: "Several accounts, pick one",
  one_name: "Only one name given",
  other_team: "On another team",
  roster_full: "Roster full",
  team_closed: "Team closed",
  team_not_found: "Team name not found",
  team_ambiguous: "Two teams with this name",
};

export function addButtonLabel(n: number): string {
  return `Add the ${n} ${n === 1 ? "person" : "people"} marked will be added`;
}

export type PasteApplyResult = { line: number; team: string; typed: string; name: string; username: string; outcome: "added" | "failed"; message?: string };

/** The plain sentence shown after Add. */
export function applySentence(added: number, failed: number, teams: number, skipped: number): string {
  if (added === 0 && failed === 0) return skipped > 0 ? `Nobody new to add. ${skipped} ${skipped === 1 ? "line was" : "lines were"} skipped.` : "Nobody to add.";
  const parts = [`Added ${added} ${added === 1 ? "person" : "people"} to ${teams} ${teams === 1 ? "team" : "teams"}.`];
  if (failed) parts.push(`${failed} could not be added (see below).`);
  if (skipped) parts.push(`${skipped} ${skipped === 1 ? "line was" : "lines were"} skipped.`);
  parts.push("Nobody was notified.");
  return parts.join(" ");
}
