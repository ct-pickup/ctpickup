import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { fullPersonName } from "@/lib/tournament/displayNames";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { recordOfficialScore } from "@/lib/tournament/officialScore";
import { deriveReportToken, hashReportToken, looksLikeReportToken, reportLinkSecret } from "@/lib/tournament/reportToken";
import {
  checkReport,
  officialGoals,
  orientScores,
  pickCurrentMatch,
  reportsState,
  slotHasEnded,
  teamView,
  type ReportGoal,
  type ReportInput,
  type ScoreReportRow,
} from "@/lib/tournament/teamReportLogic";

/**
 * Team score reports for group matches. The database side: finding a team from its private link, building what that team may see, saving
 * a report (safe to repeat), and turning two agreeing reports into the official result through recordOfficialScore, the same function the
 * organizer's scoring page uses.
 *
 * Privacy rule for everything a team's link returns (see teamView below): the team's own roster names, the other team's NAME, and match
 * details. Never the other team's players, never a handle, an email, a rating or anything about payment.
 */

export type ReportTeam = { captainId: string; tournamentId: string; teamName: string };

type Fail = { ok: false; status: number; code: string; error: string; official?: { own: number; opp: number } };
const fail = (status: number, code: string, error: string): Fail => ({ ok: false, status, code, error });

const NOT_SET_UP = fail(503, "not_set_up", "Score reporting is not switched on yet. Ask the organizer.");
const isMissingTable = (e: { message?: string; code?: string } | null | undefined) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205" || /relation .* does not exist|could not find the table/i.test(e.message ?? ""));

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GROUP_COLUMNS = "id, tournament_id, stage, group_name, match_number, round_number, scheduled_at, team_a_id, team_b_id, score_a, score_b, is_bye, completed_at";

type MatchRow = {
  id: string;
  tournament_id: string;
  stage: string;
  group_name: string | null;
  match_number: number;
  round_number: number | null;
  scheduled_at: string | null;
  field_number?: number | null;
  team_a_id: string | null;
  team_b_id: string | null;
  score_a: number | null;
  score_b: number | null;
  is_bye: boolean | null;
  completed_at: string | null;
};

/** Loads matches with the field when its column exists, without it when the database update has not been applied. */
async function selectMatches(admin: SupabaseClient, build: (columns: string) => PromiseLike<{ data: unknown; error: { message?: string; code?: string } | null }>) {
  const first = await build(`${GROUP_COLUMNS}, field_number`);
  if (!first.error) return { rows: (first.data ?? []) as MatchRow[], error: null };
  if (!isMissingColumn(first.error)) return { rows: [] as MatchRow[], error: first.error };
  const second = await build(GROUP_COLUMNS);
  return { rows: (second.data ?? []) as MatchRow[], error: second.error };
}

// ---- finding a team from its link ----------------------------------------------------------------------------------------------------

/** The team a link belongs to, or null for ANY problem (unknown, malformed, replaced, team no longer approved): one answer, nothing to learn. */
export async function resolveTeam(admin: SupabaseClient, token: unknown): Promise<{ ok: true; team: ReportTeam } | Fail> {
  const notFound = fail(404, "invalid_link", "This link is not valid. Ask the organizer for a new one.");
  if (!looksLikeReportToken(token)) return notFound;
  const link = await admin.from("tournament_report_links").select("captain_id, tournament_id").eq("token_hash", hashReportToken(token)).maybeSingle();
  if (link.error) return isMissingTable(link.error) ? NOT_SET_UP : fail(500, "load_failed", "Something went wrong. Try again in a moment.");
  const row = link.data as { captain_id: string; tournament_id: string } | null;
  if (!row) return notFound;
  const cap = await admin.from("tournament_captains").select("id, team_name, status, tournament_id").eq("id", row.captain_id).maybeSingle();
  const c = cap.data as { id: string; team_name: string | null; status: string | null; tournament_id: string } | null;
  if (cap.error || !c || String(c.tournament_id) !== String(row.tournament_id)) return notFound;
  if (!(PAID_OR_READY_CAPTAIN_STATUSES as readonly string[]).includes(String(c.status))) return notFound;
  return { ok: true, team: { captainId: c.id, tournamentId: c.tournament_id, teamName: String(c.team_name ?? "Your team") } };
}

// ---- the team's own roster -----------------------------------------------------------------------------------------------------------

/** An opaque id for a player, only meaningful on this team's page. It is not the user id. */
export const rosterKey = (captainId: string, userId: string) => createHash("sha256").update(`${captainId}:${userId}`).digest("hex").slice(0, 16);

/** This team's players: the captain and the accepted roster, full names (the organizer allowed full names on a team's own report page). */
export async function loadOwnRoster(admin: SupabaseClient, team: ReportTeam): Promise<{ key: string; name: string }[]> {
  const cap = await admin.from("tournament_captains").select("user_id").eq("id", team.captainId).maybeSingle();
  const roster = await admin.from("tournament_roster").select("user_id").eq("captain_id", team.captainId).eq("status", "accepted");
  const ids = [
    ...new Set(
      [String((cap.data as { user_id?: string } | null)?.user_id ?? ""), ...((roster.data ?? []) as { user_id?: string | null }[]).map((r) => String(r.user_id ?? ""))].filter(Boolean),
    ),
  ];
  if (!ids.length) return [];
  const profiles = await admin.from("profiles").select("id, first_name, last_name").in("id", ids);
  const byId = new Map(((profiles.data ?? []) as { id: string; first_name?: string | null; last_name?: string | null }[]).map((p) => [String(p.id), p]));
  return ids
    .map((id) => ({ key: rosterKey(team.captainId, id), name: fullPersonName(byId.get(id)?.first_name, byId.get(id)?.last_name) }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

// ---- what a team sees ----------------------------------------------------------------------------------------------------------------

export type MatchStatus =
  | "not_reported" // nothing from this team yet
  | "sent" // this team sent a report, the other has not
  | "other_sent" // the other team sent one, this team has not (the score is NOT shown)
  | "waiting_organizer" // both sent, the scores differ: the organizer decides
  | "confirmed"; // official

export type TeamMatchView = {
  id: string;
  time: string | null;
  field: number | null;
  slot: number | null;
  opponent: string;
  status: MatchStatus;
  /** What this team sent (own score first), so the page can show it and allow an edit until the match is confirmed. */
  my_report: { own_score: number; opp_score: number; goals: { key: string | null; other: boolean }[] } | null;
  /** The official score, own team first. Only when confirmed. */
  official: { own: number; opp: number } | null;
  can_edit: boolean;
};

export type TeamView = {
  team: { name: string };
  roster: { key: string; name: string }[];
  current_match_id: string | null;
  matches: TeamMatchView[];
  server_time: string;
};

type ReportRow = { match_id: string; captain_id: string; score_a: number; score_b: number; goals: ReportGoal[] | null; client_seq: number; claimed_at: string | null };

const statusOf = (m: MatchRow, myId: string, reports: ReportRow[]): MatchStatus => {
  if (m.completed_at) return "confirmed";
  const mine = reports.find((r) => r.captain_id === myId);
  const theirs = reports.find((r) => r.captain_id !== myId);
  if (mine && theirs) return "waiting_organizer";
  if (mine) return "sent";
  if (theirs) return "other_sent";
  return "not_reported";
};

export async function loadTeamView(admin: SupabaseClient, team: ReportTeam, nowMs: number = Date.now()): Promise<{ ok: true; view: TeamView } | Fail> {
  const ms = await selectMatches(admin, (cols) =>
    admin
      .from("tournament_matches")
      .select(cols)
      .eq("tournament_id", team.tournamentId)
      .eq("stage", "group")
      .or(`team_a_id.eq.${team.captainId},team_b_id.eq.${team.captainId}`),
  );
  if (ms.error) return fail(500, "load_failed", "Something went wrong. Try again in a moment.");
  const matches = ms.rows.filter((m) => !m.is_bye && m.team_a_id && m.team_b_id);

  const matchIds = matches.map((m) => m.id);
  const repRes = matchIds.length ? await admin.from("tournament_match_reports").select("match_id, captain_id, score_a, score_b, goals, client_seq, claimed_at").in("match_id", matchIds) : { data: [], error: null };
  if (repRes.error) return isMissingTable(repRes.error) ? NOT_SET_UP : fail(500, "load_failed", "Something went wrong. Try again in a moment.");
  const reports = (repRes.data ?? []) as ReportRow[];

  const oppIds = [...new Set(matches.map((m) => (m.team_a_id === team.captainId ? m.team_b_id : m.team_a_id)).filter((x): x is string => !!x))];
  const names = oppIds.length ? await admin.from("tournament_captains").select("id, team_name").in("id", oppIds) : { data: [] };
  const nameOf = new Map(((names.data ?? []) as { id: string; team_name: string | null }[]).map((c) => [String(c.id), String(c.team_name ?? "Opponent")]));

  const roster = await loadOwnRoster(admin, team);

  const list: TeamMatchView[] = matches
    .sort((a, b) => (a.scheduled_at ?? "9").localeCompare(b.scheduled_at ?? "9") || a.match_number - b.match_number)
    .map((m) => {
      const isA = m.team_a_id === team.captainId;
      const rs = reports.filter((r) => r.match_id === m.id);
      const mine = rs.find((r) => r.captain_id === team.captainId);
      const status = statusOf(m, team.captainId, rs);
      const view = mine ? teamView(isA, mine.score_a, mine.score_b) : null;
      return {
        id: m.id,
        time: m.scheduled_at,
        field: m.field_number ?? null,
        slot: m.round_number,
        opponent: nameOf.get(String(isA ? m.team_b_id : m.team_a_id)) ?? "Opponent",
        status,
        my_report: mine && view ? { own_score: view.own, opp_score: view.opp, goals: (mine.goals ?? []).map((g) => ({ key: g.key, other: g.other === true })) } : null,
        official: m.completed_at && m.score_a !== null && m.score_b !== null ? teamView(isA, m.score_a, m.score_b) : null,
        can_edit: !m.completed_at,
      };
    });

  return {
    ok: true,
    view: {
      team: { name: team.teamName },
      roster,
      current_match_id: pickCurrentMatch(matches.map((m) => ({ id: m.id, scheduled_at: m.scheduled_at, completed_at: m.completed_at, match_number: m.match_number })), nowMs),
      matches: list,
      server_time: new Date(nowMs).toISOString(),
    },
  };
}

// ---- saving a report -----------------------------------------------------------------------------------------------------------------

export type SubmitOutcome =
  | { ok: true; status: MatchStatus; stale: boolean; official: { own: number; opp: number } | null }
  | Fail;

export async function submitReport(admin: SupabaseClient, team: ReportTeam, input: ReportInput, nowMs: number = Date.now()): Promise<SubmitOutcome> {
  const matchId = typeof input.match_id === "string" ? input.match_id : "";
  if (!matchId) return fail(400, "bad_match", "Pick a match first.");
  // Anything that is not an id answers like a match that is not theirs (and never reaches the database as a bad id).
  if (!UUID_SHAPE.test(matchId)) return fail(404, "no_such_match", "That match is not one of your group matches.");

  const ms = await selectMatches(admin, (cols) => admin.from("tournament_matches").select(cols).eq("id", matchId).eq("tournament_id", team.tournamentId).eq("stage", "group"));
  if (ms.error) return fail(500, "load_failed", "Something went wrong. Try again in a moment.");
  const match = ms.rows[0];
  // Not found, not a group match of this tournament, or not this team's match: the same answer, so a team cannot probe other matches.
  if (!match || match.is_bye || (match.team_a_id !== team.captainId && match.team_b_id !== team.captainId)) {
    return fail(404, "no_such_match", "That match is not one of your group matches.");
  }
  if (match.completed_at) {
    const isA = match.team_a_id === team.captainId;
    return {
      ok: false,
      status: 409,
      code: "confirmed",
      error: "This match is already confirmed, so the score can't be changed here. Tell the organizer if it is wrong.",
      ...(match.score_a !== null && match.score_b !== null ? { official: teamView(isA, match.score_a, match.score_b) } : {}),
    };
  }
  // Two agreeing reports are being turned into the official score right now: no edit slips in between.
  const claimed = await admin.from("tournament_match_reports").select("id").eq("match_id", matchId).not("claimed_at", "is", null).limit(1);
  if (!claimed.error && claimed.data?.length) {
    return fail(409, "confirming", "Both teams agree, so this match is being confirmed right now. The score can't be changed here.");
  }

  const roster = await loadOwnRoster(admin, team);
  const keys = new Map(roster.map((p) => [p.key, p.name]));
  const checked = checkReport(input, keys);
  if (!checked.ok) return fail(400, checked.code, checked.error);
  const { own, opp, goals, clientSeq } = checked.report;
  const isA = match.team_a_id === team.captainId;
  const { score_a, score_b } = orientScores(isA, own, opp);

  const existing = await admin.from("tournament_match_reports").select("id, client_seq").eq("match_id", matchId).eq("captain_id", team.captainId).maybeSingle();
  if (existing.error) return isMissingTable(existing.error) ? NOT_SET_UP : fail(500, "save_failed", "Something went wrong. Try again in a moment.");
  const prior = existing.data as { id: string; client_seq: number } | null;

  // A late retry of an older edit never overwrites a newer one. It is not an error: the newer one is already saved.
  const stale = !!prior && Number(prior.client_seq) > clientSeq;
  if (!stale) {
    const nowIso = new Date(nowMs).toISOString();
    const write = prior
      ? await admin.from("tournament_match_reports").update({ score_a, score_b, goals, client_seq: clientSeq, updated_at: nowIso }).eq("id", prior.id)
      : await admin
          .from("tournament_match_reports")
          .upsert({ tournament_id: team.tournamentId, match_id: matchId, captain_id: team.captainId, score_a, score_b, goals, client_seq: clientSeq, updated_at: nowIso }, { onConflict: "match_id,captain_id" });
    if (write.error) return fail(500, "save_failed", "That was not saved. Try again in a moment.");
  }

  const settled = await reconcileMatch(admin, matchId);
  const rs = await admin.from("tournament_match_reports").select("match_id, captain_id, score_a, score_b, goals, client_seq, claimed_at").eq("match_id", matchId);
  const fresh = await selectMatches(admin, (cols) => admin.from("tournament_matches").select(cols).eq("id", matchId));
  const m2 = fresh.rows[0] ?? match;
  const status = statusOf(m2, team.captainId, (rs.data ?? []) as ReportRow[]);
  return {
    ok: true,
    status: settled === "error" ? "waiting_organizer" : status,
    stale,
    official: m2.completed_at && m2.score_a !== null && m2.score_b !== null ? teamView(isA, m2.score_a, m2.score_b) : null,
  };
}

// ---- two reports become the official result ------------------------------------------------------------------------------------------

async function audit(admin: SupabaseClient, actorId: string | null, action: string, detail: Record<string, unknown>) {
  try {
    await admin.from("admin_audit_log").insert({ actor_id: actorId, action, detail: { ...detail, at: new Date().toISOString() } });
  } catch {
    /* the result is already saved; a missing log line must not undo it */
  }
}

export type Reconciled = "none" | "one" | "differ" | "confirmed" | "already_official" | "busy" | "error";

/**
 * Looks at the two reports of a match. Same score from both teams: save it as official (once, even if both phones send at the same
 * instant). Different scores or only one report: nothing is saved. Safe to call any number of times.
 */
export async function reconcileMatch(admin: SupabaseClient, matchId: string): Promise<Reconciled> {
  const ms = await selectMatches(admin, (cols) => admin.from("tournament_matches").select(cols).eq("id", matchId));
  const match = ms.rows[0];
  if (!match || match.stage !== "group" || !match.team_a_id || !match.team_b_id) return "error";
  if (match.completed_at) return "already_official";
  const rs = await admin.from("tournament_match_reports").select("match_id, captain_id, score_a, score_b, goals").eq("match_id", matchId);
  if (rs.error) return "error";
  const reports = ((rs.data ?? []) as ScoreReportRow[]).map((r) => ({ ...r, goals: r.goals ?? [] }));
  const state = reportsState(reports, match.team_a_id, match.team_b_id);
  if (state === "none" || state === "one" || state === "differ") return state;

  // Both agree. One request claims the match (the first to flip claimed_at from empty); the other leaves it to that one.
  const claim = await admin.from("tournament_match_reports").update({ claimed_at: new Date().toISOString() }).eq("match_id", matchId).eq("captain_id", match.team_a_id).is("claimed_at", null).select("id");
  if (claim.error) return "error";
  if (!claim.data?.length) return "busy";

  const a = reports.find((r) => r.captain_id === match.team_a_id)!;
  const done = await recordOfficialScore(admin, {
    tournamentId: match.tournament_id,
    matchId,
    scoreA: a.score_a,
    scoreB: a.score_b,
    goals: officialGoals(reports, match.team_a_id, match.team_b_id, a.score_a, a.score_b),
    actorId: null,
  });
  if (!done.ok) {
    await admin.from("tournament_match_reports").update({ claimed_at: null }).eq("match_id", matchId).eq("captain_id", match.team_a_id);
    return "error";
  }
  await audit(admin, null, "tournament_score_reported_by_teams", {
    tournament_id: match.tournament_id,
    match_id: matchId,
    score_a: a.score_a,
    score_b: a.score_b,
    source: "teams",
    team_a_id: match.team_a_id,
    team_b_id: match.team_b_id,
  });
  return "confirmed";
}

// ---- the organizer's side ------------------------------------------------------------------------------------------------------------

export type LinkRow = { captain_id: string; team_name: string; token: string };

async function approvedTeams(admin: SupabaseClient, tournamentId: string) {
  const r = await admin.from("tournament_captains").select("id, team_name, status").eq("tournament_id", tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);
  return { rows: ((r.data ?? []) as { id: string; team_name: string | null }[]), error: r.error };
}

/** Makes sure every approved team has a link (creating the missing ones) and returns them all. Safe to repeat. */
export async function ensureLinks(admin: SupabaseClient, tournamentId: string): Promise<{ ok: true; links: LinkRow[] } | Fail> {
  const secret = reportLinkSecret();
  if (!secret) return fail(503, "no_secret", "The server has no key to make links with.");
  const teams = await approvedTeams(admin, tournamentId);
  if (teams.error) return fail(500, "load_failed", teams.error.message ?? "Could not load the teams.");
  const have = await admin.from("tournament_report_links").select("captain_id, token_version").eq("tournament_id", tournamentId);
  if (have.error) return isMissingTable(have.error) ? NOT_SET_UP : fail(500, "load_failed", have.error.message ?? "Could not load the links.");
  const versions = new Map(((have.data ?? []) as { captain_id: string; token_version: number }[]).map((l) => [String(l.captain_id), Number(l.token_version)]));
  const missing = teams.rows.filter((t) => !versions.has(String(t.id)));
  if (missing.length) {
    const ins = await admin.from("tournament_report_links").upsert(
      missing.map((t) => ({ captain_id: t.id, tournament_id: tournamentId, token_hash: hashReportToken(deriveReportToken(secret, String(t.id), 1)), token_version: 1 })),
      { onConflict: "captain_id", ignoreDuplicates: true },
    );
    if (ins.error) return fail(500, "save_failed", ins.error.message ?? "Could not create the links.");
    for (const t of missing) versions.set(String(t.id), 1);
  }
  const reread = missing.length ? await admin.from("tournament_report_links").select("captain_id, token_version").eq("tournament_id", tournamentId) : null;
  if (reread && !reread.error) for (const l of (reread.data ?? []) as { captain_id: string; token_version: number }[]) versions.set(String(l.captain_id), Number(l.token_version));
  const links = teams.rows
    .map((t) => ({ captain_id: String(t.id), team_name: String(t.team_name ?? "Team"), token: deriveReportToken(secret, String(t.id), versions.get(String(t.id)) ?? 1) }))
    .sort((a, b) => a.team_name.localeCompare(b.team_name));
  return { ok: true, links };
}

/** A new link for one team. The old link stops working at once. */
export async function regenerateLink(admin: SupabaseClient, tournamentId: string, captainId: string, actorId: string): Promise<{ ok: true; link: LinkRow } | Fail> {
  const secret = reportLinkSecret();
  if (!secret) return fail(503, "no_secret", "The server has no key to make links with.");
  const teams = await approvedTeams(admin, tournamentId);
  const team = teams.rows.find((t) => String(t.id) === captainId);
  if (!team) return fail(404, "no_such_team", "That team is not an approved team of this tournament.");
  const cur = await admin.from("tournament_report_links").select("token_version").eq("captain_id", captainId).maybeSingle();
  if (cur.error) return isMissingTable(cur.error) ? NOT_SET_UP : fail(500, "load_failed", cur.error.message ?? "Could not load the link.");
  const version = Number((cur.data as { token_version?: number } | null)?.token_version ?? 0) + 1;
  const token = deriveReportToken(secret, captainId, version);
  const write = await admin
    .from("tournament_report_links")
    .upsert({ captain_id: captainId, tournament_id: tournamentId, token_hash: hashReportToken(token), token_version: version, rotated_at: new Date().toISOString() }, { onConflict: "captain_id" });
  if (write.error) return fail(500, "save_failed", write.error.message ?? "Could not make a new link.");
  await audit(admin, actorId, "tournament_report_link_regenerated", { tournament_id: tournamentId, captain_id: captainId, version });
  return { ok: true, link: { captain_id: captainId, team_name: String(team.team_name ?? "Team"), token } };
}

export type AttentionKind = "differ" | "agreed_not_saved" | "single_pending" | "single_waiting";

export type AttentionItem = {
  kind: AttentionKind;
  match_id: string;
  group: string | null;
  slot: number | null;
  time: string | null;
  field: number | null;
  team_a: { id: string; name: string };
  team_b: { id: string; name: string };
  /** Each team's report, in the match's order (team A score first). */
  reports: { captain_id: string; team_name: string; score_a: number; score_b: number; scorers: string[]; updated_at: string | null }[];
};

/** Matches that need the organizer: scores that differ, agreed scores that did not save, and one-sided reports (pending once the slot is over). */
export async function listAttention(admin: SupabaseClient, tournamentId: string, nowMs: number = Date.now()): Promise<{ ok: true; items: AttentionItem[] } | Fail> {
  const rs = await admin.from("tournament_match_reports").select("match_id, captain_id, score_a, score_b, goals, updated_at").eq("tournament_id", tournamentId);
  if (rs.error) return isMissingTable(rs.error) ? NOT_SET_UP : fail(500, "load_failed", rs.error.message ?? "Could not load the reports.");
  const reports = (rs.data ?? []) as (ScoreReportRow & { match_id: string; updated_at: string | null })[];
  const ids = [...new Set(reports.map((r) => r.match_id))];
  if (!ids.length) return { ok: true, items: [] };
  const ms = await selectMatches(admin, (cols) => admin.from("tournament_matches").select(cols).in("id", ids));
  if (ms.error) return fail(500, "load_failed", ms.error.message ?? "Could not load the matches.");
  const teamIds = [...new Set(ms.rows.flatMap((m) => [m.team_a_id, m.team_b_id]).filter((x): x is string => !!x))];
  const caps = await admin.from("tournament_captains").select("id, team_name").in("id", teamIds);
  const nameOf = new Map(((caps.data ?? []) as { id: string; team_name: string | null }[]).map((c) => [String(c.id), String(c.team_name ?? "Team")]));

  const items: AttentionItem[] = [];
  for (const m of ms.rows) {
    if (m.completed_at || !m.team_a_id || !m.team_b_id) continue; // official already: nothing to decide here
    const mine = reports.filter((r) => r.match_id === m.id);
    const state = reportsState(mine, m.team_a_id, m.team_b_id);
    let kind: AttentionKind | null = null;
    if (state === "differ") kind = "differ";
    else if (state === "agree") kind = "agreed_not_saved";
    else if (state === "one") kind = slotHasEnded(m, nowMs) ? "single_pending" : "single_waiting";
    if (!kind) continue;
    items.push({
      kind,
      match_id: m.id,
      group: m.group_name,
      slot: m.round_number,
      time: m.scheduled_at,
      field: m.field_number ?? null,
      team_a: { id: m.team_a_id, name: nameOf.get(m.team_a_id) ?? "Team A" },
      team_b: { id: m.team_b_id, name: nameOf.get(m.team_b_id) ?? "Team B" },
      reports: mine.map((r) => ({
        captain_id: r.captain_id,
        team_name: nameOf.get(r.captain_id) ?? "Team",
        score_a: r.score_a,
        score_b: r.score_b,
        scorers: (r.goals ?? []).map((g) => g.name),
        updated_at: r.updated_at,
      })),
    });
  }
  const rank: Record<AttentionKind, number> = { differ: 0, agreed_not_saved: 1, single_pending: 2, single_waiting: 3 };
  items.sort((a, b) => rank[a.kind] - rank[b.kind] || (a.time ?? "").localeCompare(b.time ?? ""));
  return { ok: true, items };
}

/** The organizer accepts one team's report as the official result (one tap). Goals come from the reports that agree with that score. */
export async function acceptReport(
  admin: SupabaseClient,
  input: { tournamentId: string; matchId: string; captainId: string; actorId: string },
): Promise<{ ok: true; first_completion: boolean; rating: unknown } | Fail> {
  const ms = await selectMatches(admin, (cols) => admin.from("tournament_matches").select(cols).eq("id", input.matchId).eq("tournament_id", input.tournamentId));
  const match = ms.rows[0];
  if (!match || match.stage !== "group" || !match.team_a_id || !match.team_b_id) return fail(404, "no_such_match", "That is not a group match of this tournament.");
  if (match.completed_at) return fail(409, "already_official", "This match already has an official score. Change it from the match list below.");
  const rs = await admin.from("tournament_match_reports").select("match_id, captain_id, score_a, score_b, goals").eq("match_id", input.matchId);
  if (rs.error) return fail(500, "load_failed", rs.error.message ?? "Could not load the reports.");
  const reports = ((rs.data ?? []) as ScoreReportRow[]).map((r) => ({ ...r, goals: r.goals ?? [] }));
  const chosen = reports.find((r) => r.captain_id === input.captainId);
  if (!chosen) return fail(404, "no_such_report", "That team has not sent a report for this match.");
  const done = await recordOfficialScore(admin, {
    tournamentId: input.tournamentId,
    matchId: input.matchId,
    scoreA: chosen.score_a,
    scoreB: chosen.score_b,
    goals: officialGoals(reports, match.team_a_id, match.team_b_id, chosen.score_a, chosen.score_b),
    actorId: input.actorId,
  });
  if (!done.ok) return fail(done.status, done.code, done.error);
  await audit(admin, input.actorId, "tournament_score_report_accepted", {
    tournament_id: input.tournamentId,
    match_id: input.matchId,
    accepted_captain_id: input.captainId,
    score_a: chosen.score_a,
    score_b: chosen.score_b,
    reports_received: reports.length,
  });
  return { ok: true, first_completion: done.first_completion, rating: done.rating };
}
