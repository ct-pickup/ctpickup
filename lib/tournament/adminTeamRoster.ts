import type { SupabaseClient } from "@supabase/supabase-js";
import { loadCapacity } from "@/lib/tournament/capacity";
import { profileDisplayName } from "@/lib/tournament/displayNames";
import { isPaidOrReadyCaptainStatus } from "@/lib/tournament/outdoorTournamentConstants";
import { rosterIsFull, effectiveRosterCap } from "@/lib/tournament/rosterCap";
import { syncCaptainPlayersPaid } from "@/lib/tournament/syncCaptainPlayersPaid";
import { addUserToTournamentTeamRoom } from "@/lib/chat/tournamentTeamRoom";

/**
 * Admin-only tools to build a team without the captain or the players doing anything:
 *   A. add a team for a captain (no claim needed, no payment needed)
 *   B. add a player to a team (no invite, no accept step)
 *   C. remove a player from a team (never the captain)
 *
 * None of them sends a push or an email. Each writes one admin_audit_log line (who, what, when). If that line cannot be written, the change
 * is undone and the admin is told nothing happened, so a failure is never shown as success.
 *
 * The rules the captain's own routes enforce are enforced here too: the roster cap (10, see rosterCap.ts), the team limit (max_teams),
 * one team per captain per tournament, and a player on one team only. The travel range is deliberately skipped (an admin decision); the
 * audit line says so.
 */

export const ADD_TEAM_ACTION = "admin_add_team";
export const ADD_PLAYER_ACTION = "admin_add_roster_player";
export const REMOVE_PLAYER_ACTION = "admin_remove_roster_player";

export type TeamToolOutcome<T = Record<string, unknown>> = { ok: true; data: T } | { ok: false; status: number; error: string; code: string };

const fail = (status: number, code: string, error: string): { ok: false; status: number; error: string; code: string } => ({ ok: false, status, code, error });
const NOT_ADMIN = fail(403, "forbidden", "Only an admin can do this.");
const NOT_SAVED = fail(500, "audit_failed", "The history line could not be saved, so nothing was changed. Try again.");

const CLOSED_STATUSES = new Set(["claim_rejected", "released_expired", "cancelled"]);
const LIVE_ROSTER = new Set(["invited", "accepted"]);

export const MIN_NAME = 2;
export const MAX_NAME = 60;
/** The claim form allows 5 to 25. An admin-made team starts at 5 (the smallest) unless the admin says more. */
export const DEFAULT_EXPECTED_PLAYERS = 5;

async function actorIsAdmin(admin: SupabaseClient, actorId: string | null | undefined): Promise<boolean> {
  if (!actorId) return false;
  const { data } = await admin.from("profiles").select("is_admin").eq("id", actorId).maybeSingle();
  return (data as { is_admin?: boolean } | null)?.is_admin === true;
}

async function audit(admin: SupabaseClient, actorId: string, action: string, detail: Record<string, unknown>): Promise<boolean> {
  try {
    const { error } = await admin.from("admin_audit_log").insert({ actor_id: actorId, action, detail });
    return !error;
  } catch {
    return false;
  }
}

type CaptainRow = { id: string; tournament_id: string; user_id: string | null; status: string | null; team_name: string | null; expected_players: number | null };

function cleanName(raw: unknown): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

/** The one team (captain row) this person is on in this tournament, as the captain or as an invited or accepted player. */
async function teamOfPlayer(admin: SupabaseClient, tournamentId: string, userId: string): Promise<{ error: string | null; team: { captainId: string; teamName: string; asCaptain: boolean; rosterId: string | null; rosterStatus: string | null } | null; others: number }> {
  const caps = await admin.from("tournament_captains").select("id,user_id,team_name,status").eq("tournament_id", tournamentId);
  if (caps.error) return { error: caps.error.message, team: null, others: 0 };
  const rows = (caps.data ?? []) as Array<{ id: string; user_id: string | null; team_name: string | null; status: string | null }>;
  const open = rows.filter((c) => !CLOSED_STATUSES.has(String(c.status ?? "")));
  const asCap = open.find((c) => String(c.user_id) === userId);
  if (asCap) return { error: null, team: { captainId: String(asCap.id), teamName: String(asCap.team_name ?? "a team"), asCaptain: true, rosterId: null, rosterStatus: null }, others: 0 };
  const ids = open.map((c) => String(c.id));
  if (!ids.length) return { error: null, team: null, others: 0 };
  const ros = await admin.from("tournament_roster").select("id,captain_id,status").in("captain_id", ids).eq("user_id", userId);
  if (ros.error) return { error: ros.error.message, team: null, others: 0 };
  const live = ((ros.data ?? []) as Array<{ id: string; captain_id: string; status: string }>).filter((r) => LIVE_ROSTER.has(String(r.status)));
  const first = live[0];
  if (!first) return { error: null, team: null, others: 0 };
  const cap = open.find((c) => String(c.id) === String(first.captain_id))!;
  return { error: null, team: { captainId: String(cap.id), teamName: String(cap.team_name ?? "a team"), asCaptain: false, rosterId: String(first.id), rosterStatus: String(first.status) }, others: live.length - 1 };
}

async function loadName(admin: SupabaseClient, userId: string): Promise<{ error: string | null; name: string | null }> {
  const r = await admin.from("profiles").select("first_name,last_name").eq("id", userId).maybeSingle();
  if (r.error) return { error: r.error.message, name: null };
  const row = r.data as { first_name?: string | null; last_name?: string | null } | null;
  if (!row) return { error: null, name: null };
  return { error: null, name: profileDisplayName(row.first_name, row.last_name) };
}

async function loadTournament(admin: SupabaseClient, tournamentId: string) {
  const t = await admin.from("tournaments").select("id,canceled_at").eq("id", tournamentId).maybeSingle();
  if (t.error) return { error: t.error.message, row: null };
  return { error: null, row: t.data as { id: string; canceled_at?: string | null } | null };
}

/** A. Add a team for a captain. */
export async function addTeamForCaptain(
  admin: SupabaseClient,
  input: { actorId: string; tournamentId: string; userId: string; teamName: unknown; captainName: unknown; expectedPlayers?: unknown },
): Promise<TeamToolOutcome<{ captain_id: string; team_name: string }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.tournamentId || !input.userId) return fail(400, "missing_fields", "Choose a tournament and a captain.");
  const teamName = cleanName(input.teamName);
  const captainName = cleanName(input.captainName);
  if (teamName.length < MIN_NAME || teamName.length > MAX_NAME) return fail(400, "team_name", `Enter a team name of ${MIN_NAME} to ${MAX_NAME} letters.`);
  if (captainName.length < MIN_NAME || captainName.length > MAX_NAME) return fail(400, "captain_name", `Enter the captain's name (${MIN_NAME} to ${MAX_NAME} letters).`);
  const expectedRaw = input.expectedPlayers === undefined || input.expectedPlayers === null || input.expectedPlayers === "" ? DEFAULT_EXPECTED_PLAYERS : Number(input.expectedPlayers);
  if (!Number.isInteger(expectedRaw) || expectedRaw < 5 || expectedRaw > 25) return fail(400, "expected_players", "Expected players must be a whole number from 5 to 25.");

  const t = await loadTournament(admin, input.tournamentId);
  if (t.error) return fail(500, "lookup_failed", "Could not load the tournament. Try again.");
  if (!t.row) return fail(404, "tournament_not_found", "Tournament not found.");
  if (t.row.canceled_at) return fail(409, "tournament_canceled", "This tournament was canceled.");

  const who = await loadName(admin, input.userId);
  if (who.error) return fail(500, "lookup_failed", "Could not load the player. Try again.");
  if (!who.name) return fail(404, "player_not_found", "We could not find that player.");

  // A second team for the same captain in the same tournament (a closed claim counts too: the captain row is unique per tournament).
  const mine = await admin.from("tournament_captains").select("id,status,team_name").eq("tournament_id", input.tournamentId).eq("user_id", input.userId).maybeSingle();
  if (mine.error) return fail(500, "lookup_failed", "Could not check the captain's team. Try again.");
  if (mine.data) {
    const m = mine.data as { status: string | null; team_name: string | null };
    return fail(409, "captain_has_team", CLOSED_STATUSES.has(String(m.status ?? ""))
      ? `${who.name} already has a closed claim in this tournament (${m.team_name ?? "a team"}). Ask them to send a new claim.`
      : `${who.name} already has a team in this tournament (${m.team_name ?? "a team"}). A captain can only have one team.`);
  }

  // A player who is already on someone else's roster cannot also captain a team.
  const on = await teamOfPlayer(admin, input.tournamentId, input.userId);
  if (on.error) return fail(500, "lookup_failed", "Could not check the teams. Try again.");
  if (on.team) return fail(409, "player_on_team", `${who.name} is already on the team ${on.team.teamName} in this tournament. Remove them from that team first.`);

  // Every place taken by paid teams: refuse, as Mark paid would.
  const room = await loadCapacity(admin, input.tournamentId);
  if (!room.ok) return fail(500, "lookup_failed", "Could not check how many teams there are. Try again.");
  if (room.capacity.full) return fail(409, "tournament_full", `All ${room.capacity.max} team places are taken. Raise the maximum number of teams in the tournament settings first.`);

  const now = new Date().toISOString();
  const ins = await admin
    .from("tournament_captains")
    .insert({
      tournament_id: input.tournamentId,
      user_id: input.userId,
      status: "claim_submitted",
      captain_verified: true,
      captain_name: captainName,
      team_name: teamName,
      expected_players: expectedRaw,
      claim_submitted_at: now,
    })
    .select("id")
    .single();
  if (ins.error || !ins.data) {
    // Two presses at once, or the database's own one-team-per-captain rule: say it plainly.
    if (/duplicate|unique/i.test(ins.error?.message ?? "")) return fail(409, "captain_has_team", `${who.name} already has a team in this tournament. A captain can only have one team.`);
    return fail(500, "save_failed", "The team could not be saved. Nothing was changed.");
  }
  const captainId = String((ins.data as { id: string }).id);

  const logged = await audit(admin, input.actorId, ADD_TEAM_ACTION, { tournament_id: input.tournamentId, captain_id: captainId, user_id: input.userId, team_name: teamName, captain_name: captainName, expected_players: expectedRaw, payment: "none", at: now });
  if (!logged) {
    await admin.from("tournament_captains").delete().eq("id", captainId);
    return NOT_SAVED;
  }
  return { ok: true, data: { captain_id: captainId, team_name: teamName } };
}

/** B. Add a player to a team, already accepted. */
export async function addPlayerToTeam(
  admin: SupabaseClient,
  input: { actorId: string; captainId: string; userId: string },
): Promise<TeamToolOutcome<{ roster_id: string; flipped: boolean; players: number }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.captainId || !input.userId) return fail(400, "missing_fields", "Choose a team and a player.");

  const c = await admin.from("tournament_captains").select("id,tournament_id,user_id,status,team_name,expected_players").eq("id", input.captainId).maybeSingle();
  if (c.error) return fail(500, "lookup_failed", "Could not load the team. Try again.");
  const cap = c.data as CaptainRow | null;
  if (!cap) return fail(404, "team_not_found", "That team was not found.");
  const teamName = String(cap.team_name ?? "this team");
  if (CLOSED_STATUSES.has(String(cap.status ?? ""))) return fail(409, "team_closed", `${teamName} has a closed claim, so players cannot be added to it.`);
  const tournamentId = String(cap.tournament_id);

  const who = await loadName(admin, input.userId);
  if (who.error) return fail(500, "lookup_failed", "Could not load the player. Try again.");
  if (!who.name) return fail(404, "player_not_found", "We could not find that player.");
  if (String(cap.user_id) === input.userId) return fail(409, "is_captain", `${who.name} is the captain of ${teamName} already.`);

  // The same player on any team of this tournament: this team (accepted: stop, invited or declined: handled below) or another one (refuse).
  const on = await teamOfPlayer(admin, tournamentId, input.userId);
  if (on.error) return fail(500, "lookup_failed", "Could not check the teams. Try again.");
  if (on.team && on.team.captainId !== String(cap.id)) {
    return fail(409, "player_on_other_team", on.team.asCaptain
      ? `${who.name} is the captain of ${on.team.teamName} in this tournament, so they cannot join ${teamName}.`
      : `${who.name} is already on the team ${on.team.teamName} in this tournament${on.team.rosterStatus === "invited" ? " (invited)" : ""}. Remove them from that team first if that is wrong.`);
  }
  if (on.team && on.team.rosterStatus === "accepted") return fail(409, "already_on_team", `${who.name} is already on ${teamName}.`);

  const rows = await admin.from("tournament_roster").select("id,user_id,status").eq("captain_id", cap.id);
  if (rows.error) return fail(500, "lookup_failed", "Could not load the roster. Try again.");
  const roster = (rows.data ?? []) as Array<{ id: string; user_id: string; status: string }>;
  const mineRow = roster.find((r) => String(r.user_id) === input.userId);
  const used = roster.filter((r) => LIVE_ROSTER.has(String(r.status))).length;
  const alreadyCounted = mineRow && LIVE_ROSTER.has(String(mineRow.status));
  if (!alreadyCounted && rosterIsFull(cap.expected_players, used)) {
    return fail(409, "roster_full", `${teamName} already has ${effectiveRosterCap(cap.expected_players)} players, which is the limit. Remove someone first.`);
  }

  const now = new Date().toISOString();
  let rosterId: string;
  let flipped = false;
  let previousStatus: string | null = null;
  if (mineRow) {
    previousStatus = String(mineRow.status);
    const up = await admin.from("tournament_roster").update({ status: "accepted", responded_at: now }).eq("id", mineRow.id).eq("status", mineRow.status).select("id").maybeSingle();
    if (up.error) return fail(500, "save_failed", "The player could not be added. Nothing was changed.");
    if (!up.data) return fail(409, "changed", "That roster just changed. Reload the page and try again.");
    rosterId = String(mineRow.id);
    flipped = true;
  } else {
    const ins = await admin.from("tournament_roster").insert({ tournament_id: tournamentId, captain_id: cap.id, user_id: input.userId, status: "accepted", responded_at: now }).select("id").single();
    if (ins.error || !ins.data) return fail(500, "save_failed", "The player could not be added. Nothing was changed.");
    rosterId = String((ins.data as { id: string }).id);
  }

  const logged = await audit(admin, input.actorId, ADD_PLAYER_ACTION, {
    tournament_id: tournamentId,
    captain_id: cap.id,
    team_name: cap.team_name,
    user_id: input.userId,
    roster_id: rosterId,
    previous_status: previousStatus,
    travel_range: "skipped",
    notified: false,
    at: now,
  });
  if (!logged) {
    // undo exactly what we did
    if (flipped && previousStatus) await admin.from("tournament_roster").update({ status: previousStatus }).eq("id", rosterId);
    else await admin.from("tournament_roster").delete().eq("id", rosterId);
    return NOT_SAVED;
  }

  await syncCaptainPlayersPaid(admin, String(cap.id));
  // Quietly give them the team chat if it already exists (no push). A team that has not paid has no chat yet; this does nothing then.
  await addUserToTournamentTeamRoom(admin, String(cap.id), tournamentId, input.userId);
  const players = 1 + roster.filter((r) => LIVE_ROSTER.has(String(r.status)) && String(r.user_id) !== input.userId).length + 1;
  return { ok: true, data: { roster_id: rosterId, flipped, players } };
}

/** C. Remove a player from a team. Never the captain. */
export async function removePlayerFromTeam(
  admin: SupabaseClient,
  input: { actorId: string; captainId: string; userId: string },
): Promise<TeamToolOutcome<{ players: number }>> {
  if (!(await actorIsAdmin(admin, input.actorId))) return NOT_ADMIN;
  if (!input.captainId || !input.userId) return fail(400, "missing_fields", "Choose a team and a player.");

  const c = await admin.from("tournament_captains").select("id,tournament_id,user_id,status,team_name,expected_players").eq("id", input.captainId).maybeSingle();
  if (c.error) return fail(500, "lookup_failed", "Could not load the team. Try again.");
  const cap = c.data as CaptainRow | null;
  if (!cap) return fail(404, "team_not_found", "That team was not found.");
  const who = await loadName(admin, input.userId);
  if (who.error) return fail(500, "lookup_failed", "Could not load the player. Try again.");
  if (String(cap.user_id) === input.userId) return fail(409, "is_captain", `${who.name ?? "The captain"} is the captain of ${cap.team_name ?? "this team"} and cannot be removed here.`);

  const r = await admin.from("tournament_roster").select("*").eq("captain_id", cap.id).eq("user_id", input.userId).maybeSingle();
  if (r.error) return fail(500, "lookup_failed", "Could not load the roster. Try again.");
  const row = r.data as Record<string, unknown> | null;
  if (!row) return fail(404, "not_on_team", `${who.name ?? "That player"} is not on ${cap.team_name ?? "this team"}.`);

  const del = await admin.from("tournament_roster").delete().eq("id", row.id as string);
  if (del.error) return fail(500, "save_failed", "The player could not be removed. Nothing was changed.");

  const now = new Date().toISOString();
  const logged = await audit(admin, input.actorId, REMOVE_PLAYER_ACTION, { tournament_id: cap.tournament_id, captain_id: cap.id, team_name: cap.team_name, user_id: input.userId, previous_status: row.status ?? null, notified: false, at: now });
  if (!logged) {
    await admin.from("tournament_roster").insert(row);
    return NOT_SAVED;
  }
  await syncCaptainPlayersPaid(admin, String(cap.id));
  const left = await admin.from("tournament_roster").select("status").eq("captain_id", cap.id);
  const players = 1 + ((left.data ?? []) as Array<{ status: string }>).filter((x) => LIVE_ROSTER.has(String(x.status))).length;
  return { ok: true, data: { players } };
}

// ---- what the panel shows (names as "First L.", nothing private) ----

export type PanelMember = { user_id: string; name: string; is_captain: boolean; status: "captain" | "accepted" | "invited" };
export type PanelTeam = { captain_id: string; team_name: string; captain: string; paid: boolean; approved: boolean; closed: boolean; players: number; cap: number; members: PanelMember[] };
export type PlayerHit = { user_id: string; name: string; team: string | null };

export async function loadTeamsPanel(admin: SupabaseClient, tournamentId: string): Promise<{ teams: PanelTeam[]; full: boolean; max: number | null } | { error: string }> {
  const caps = await admin.from("tournament_captains").select("id,user_id,team_name,status,captain_verified,expected_players").eq("tournament_id", tournamentId).order("claim_submitted_at", { ascending: true });
  if (caps.error) return { error: "The teams did not load. Try again." };
  const capRows = (caps.data ?? []) as Array<{ id: string; user_id: string | null; team_name: string | null; status: string | null; captain_verified: boolean | null; expected_players: number | null }>;
  const ids = capRows.map((c) => String(c.id));
  const ros = ids.length ? await admin.from("tournament_roster").select("captain_id,user_id,status").in("captain_id", ids) : { data: [], error: null };
  if (ros.error) return { error: "The rosters did not load. Try again." };
  const rosRows = ((ros.data ?? []) as Array<{ captain_id: string; user_id: string; status: string }>).filter((r) => LIVE_ROSTER.has(String(r.status)));
  const userIds = [...new Set([...capRows.map((c) => c.user_id).filter(Boolean), ...rosRows.map((r) => r.user_id)].map(String))];
  const profs = userIds.length ? await admin.from("profiles").select("id,first_name,last_name").in("id", userIds) : { data: [], error: null };
  if (profs.error) return { error: "The names did not load. Try again." };
  const names = new Map(((profs.data ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>).map((p) => [String(p.id), profileDisplayName(p.first_name, p.last_name)]));
  const room = await loadCapacity(admin, tournamentId);
  const teams: PanelTeam[] = capRows.map((c) => {
    const mine = rosRows.filter((r) => String(r.captain_id) === String(c.id));
    const captain = names.get(String(c.user_id)) ?? "Player";
    const members: PanelMember[] = [
      { user_id: String(c.user_id), name: captain, is_captain: true, status: "captain" },
      ...mine.map((r) => ({ user_id: String(r.user_id), name: names.get(String(r.user_id)) ?? "Player", is_captain: false, status: r.status === "invited" ? ("invited" as const) : ("accepted" as const) })),
    ];
    return {
      captain_id: String(c.id),
      team_name: String(c.team_name ?? "Team"),
      captain,
      paid: isPaidOrReadyCaptainStatus(c.status),
      approved: c.captain_verified === true,
      closed: CLOSED_STATUSES.has(String(c.status ?? "")),
      players: members.length,
      cap: effectiveRosterCap(c.expected_players),
      members,
    };
  });
  return { teams, full: room.ok ? room.capacity.full : false, max: room.ok ? room.capacity.max : null };
}

const MAX_TOKENS = 4;
const MAX_TOKEN_LENGTH = 40;
export const SEARCH_LIMIT = 10;

/** Words to look for. Only letters, numbers and . _ ' - survive, so nothing typed can change the shape of the filter. */
export function playerSearchTokens(q: string): string[] {
  return String(q ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._'\- ]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim().slice(0, MAX_TOKEN_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_TOKENS);
}

/** Find players by name or username. Returns "First L." and which team of this tournament they are on. Never a username, email, rating or phone. */
export async function searchPlayers(admin: SupabaseClient, input: { q: string; tournamentId: string }): Promise<{ players: PlayerHit[] } | { error: string }> {
  const tokens = playerSearchTokens(input.q);
  if (!tokens.length) return { players: [] };
  let query = admin.from("profiles").select("id,first_name,last_name");
  for (const t of tokens) query = query.or(`first_name.ilike.*${t}*,last_name.ilike.*${t}*,username.ilike.*${t}*`);
  const res = await query.order("last_name", { ascending: true, nullsFirst: false }).order("first_name", { ascending: true, nullsFirst: false }).order("id", { ascending: true }).limit(SEARCH_LIMIT);
  if (res.error) return { error: "The search did not work. Try again in a moment." };
  const rows = (res.data ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>;
  const players: PlayerHit[] = [];
  for (const r of rows) {
    const on = input.tournamentId ? await teamOfPlayer(admin, input.tournamentId, String(r.id)) : { error: null, team: null, others: 0 };
    players.push({ user_id: String(r.id), name: profileDisplayName(r.first_name, r.last_name), team: on.team ? on.team.teamName : null });
  }
  return { players };
}
