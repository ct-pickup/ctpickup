import type { SupabaseClient } from "@supabase/supabase-js";
import { eligibilityFor, loadEligibility, type Eligibility } from "@/lib/ratings/eligibility";
import { ADMIN_SET_RELIABILITY_ACTION, ELITE_RELIABILITY } from "@/lib/ratings/eligibility";
import { ADMIN_SET_RATING_ACTION, loadExactRatings } from "@/lib/ratings/exactRatings";
import { DEFAULT_BANDS, eligibilityCap, formatStars, parseRatingInput, scoreForExact, type StarBand } from "@/lib/ratings/starScale";
import { profileDisplayName } from "@/lib/tournament/displayNames";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";
import { seedTeams } from "@/lib/tournament/seeding";

/**
 * Manual ratings for the admin Ratings page.
 *
 * A manual rating writes player_ratings.score (and, when the player's normal star would differ because of the slow-moving
 * "hysteresis" rule, the half star next to it) so the app shows exactly the number that was typed. It never goes through
 * apply_result_rating, so the per-game and per-day caps (which belong to match results) are not involved, and it creates no match,
 * no rated game and no rating event. One line goes to admin_audit_log. Nothing here returns a raw score: only displayed stars.
 */

export const SET_RATING_ERRORS = {
  notFound: "That player was not found.",
  failed: "That did not save. Try again in a moment.",
  auditFailed: "The rating was saved, but the history line could not be written. Tell the developer before you rate more players.",
} as const;

type Db = SupabaseClient;

export async function loadBands(admin: Db): Promise<StarBand[]> {
  const { data, error } = await admin.from("star_bands").select("star,lower,upper,requires_verified,min_reliability").order("star");
  if (error || !data || data.length === 0) return [...DEFAULT_BANDS];
  return (data as Array<Record<string, unknown>>).map((b) => ({
    star: Number(b.star),
    lower: Number(b.lower),
    upper: b.upper == null ? null : Number(b.upper),
    requires_verified: b.requires_verified === true,
    min_reliability: b.min_reliability == null ? null : Number(b.min_reliability),
  }));
}

export type SetRatingResult =
  | { ok: true; changed: boolean; previous: number | null; rating: number; note: string | null; reliability_raised: boolean }
  | { ok: false; status: number; error: string };

export async function setPlayerRating(admin: Db, input: { adminId: string; userId: string; rating: unknown; tournamentId?: string | null; knownElite?: boolean }): Promise<SetRatingResult> {
  const parsed = parseRatingInput(input.rating);
  if (!parsed.ok) return { ok: false, status: 400, error: parsed.message };
  if (!input.userId) return { ok: false, status: 400, error: "Pick a player first." };

  const prof = await admin.from("profiles").select("id").eq("id", input.userId).maybeSingle();
  if (prof.error) return { ok: false, status: 500, error: SET_RATING_ERRORS.failed };
  if (!prof.data) return { ok: false, status: 404, error: SET_RATING_ERRORS.notFound };

  const bands = await loadBands(admin);
  const target = scoreForExact(parsed.value, bands);
  if (!target) return { ok: false, status: 400, error: "That rating is not on the scale." };

  const before = await loadExactRatings(admin, [input.userId], { includeManual: true });
  const previous = before.get(input.userId)?.exact ?? null;
  const cur = await admin.from("player_ratings").select("score,star_rating,verification,reliability").eq("user_id", input.userId).maybeSingle();
  const row = (cur.error ? null : cur.data) as { star_rating?: unknown; verification?: string | null; reliability?: unknown } | null;
  const hadRow = !!row;

  // "Known elite player": raise show-up reliability to 85 (never above, never lower) so the 4.5 and 5.0 levels are not pulled down. Verified players only.
  const wantElite = input.knownElite === true;
  if (wantElite && (row?.verification ?? "self") === "self") return { ok: false, status: 400, error: "Verify this player first. Only verified players can be marked as known elite." };
  const oldReliability = row?.reliability == null || !Number.isFinite(Number(row.reliability)) ? null : Number(row.reliability);
  const raiseReliability = wantElite && hadRow && (oldReliability == null || oldReliability < ELITE_RELIABILITY);
  const ratingChanged = !(hadRow && previous === target.exact && Number(row?.star_rating) === target.star);

  if (!ratingChanged && !raiseReliability) {
    return { ok: true, changed: false, previous, rating: target.exact, note: null, reliability_raised: false };
  }

  // The same first step as the normal approval flow: make sure the row exists (defaults for everything but the score), then set the score.
  // Score and reliability go in one write, so the star trigger sees both together.
  const payload: Record<string, unknown> = { user_id: input.userId, updated_at: new Date().toISOString() };
  if (ratingChanged) payload.score = target.score;
  if (raiseReliability) payload.reliability = ELITE_RELIABILITY;
  const up = await admin.from("player_ratings").upsert(payload, { onConflict: "user_id" });
  if (up.error) return { ok: false, status: 500, error: SET_RATING_ERRORS.failed };

  // The database moves a player's half star slowly (it only changes once the score is a full point past the edge). A hand-set rating
  // is exact, so put the half star where the typed number belongs. A later rated game goes back to the normal rules.
  const after = await admin.from("player_ratings").select("star_rating,verification,reliability").eq("user_id", input.userId).maybeSingle();
  const starNow = after.error ? null : Number((after.data as { star_rating?: unknown } | null)?.star_rating);
  if (ratingChanged && starNow !== null && starNow !== target.star) {
    const fix = await admin.from("player_ratings").update({ star_rating: target.star }).eq("user_id", input.userId);
    if (fix.error) return { ok: false, status: 500, error: SET_RATING_ERRORS.failed };
  }

  const fresh = await loadExactRatings(admin, [input.userId]);
  const shown = fresh.get(input.userId)?.exact ?? target.exact;

  if (ratingChanged) {
    const audit = await admin.from("admin_audit_log").insert({
      actor_id: input.adminId,
      action: ADMIN_SET_RATING_ACTION,
      detail: { user_id: input.userId, old_rating: previous, new_rating: shown, tournament_id: input.tournamentId ?? null, at: new Date().toISOString() },
    });
    if (audit.error) return { ok: false, status: 500, error: SET_RATING_ERRORS.auditFailed };
  }
  if (raiseReliability) {
    const relAudit = await admin.from("admin_audit_log").insert({
      actor_id: input.adminId,
      action: ADMIN_SET_RELIABILITY_ACTION,
      detail: { user_id: input.userId, old_reliability: oldReliability, new_reliability: ELITE_RELIABILITY, reason: "known_elite", at: new Date().toISOString() },
    });
    if (relAudit.error) return { ok: false, status: 500, error: SET_RATING_ERRORS.auditFailed };
  }

  const v = (after.data as { verification?: string | null; reliability?: unknown } | null) ?? null;
  const cap = eligibilityCap(v?.verification ?? row?.verification ?? "self", Number(v?.reliability ?? row?.reliability ?? 0), bands);
  const note = target.star > cap ? `Saved. This player is not verified enough for ${formatStars(target.star)} stars under the normal rules, so after their next rated game the app may move them down to ${formatStars(cap)} stars.` : null;
  const eliteNote = raiseReliability ? `Reliability set to ${ELITE_RELIABILITY}.` : null;
  return { ok: true, changed: ratingChanged, previous, rating: shown, note: [note, eliteNote].filter(Boolean).join(" ") || null, reliability_raised: raiseReliability };
}

export type BoardPlayer = { user_id: string; name: string; team_id: string; team_name: string; rating: number | null; rated: boolean; manual: boolean } & Eligibility;
export type BoardTeam = { team_id: string; team_name: string; players: number; rated_players: number; average: number | null };
export type Board = { players: BoardPlayer[]; teams: BoardTeam[]; rated_count: number; total: number };

/** Players on approved or paid teams of one tournament (captain plus accepted roster), their displayed rating, and each team's average. */
export async function loadBoard(admin: Db, tournamentId: string): Promise<Board | { error: string }> {
  const caps = await admin
    .from("tournament_captains")
    .select("id,team_name,user_id,status")
    .eq("tournament_id", tournamentId)
    .in("status", ["payment_pending", ...PAID_OR_READY_CAPTAIN_STATUSES]);
  if (caps.error) return { error: SET_RATING_ERRORS.failed };
  const teams = (caps.data ?? []) as Array<{ id: string; team_name: string | null; user_id: string | null }>;
  const teamIds = teams.map((t) => String(t.id));
  const members = new Map<string, string[]>();
  for (const t of teams) members.set(String(t.id), t.user_id ? [String(t.user_id)] : []);
  if (teamIds.length) {
    const ros = await admin.from("tournament_roster").select("captain_id,user_id").in("captain_id", teamIds).eq("status", "accepted");
    if (ros.error) return { error: SET_RATING_ERRORS.failed };
    for (const r of (ros.data ?? []) as Array<{ captain_id: string; user_id: string | null }>) {
      if (!r.user_id) continue;
      const list = members.get(String(r.captain_id)) ?? [];
      if (!list.includes(String(r.user_id))) list.push(String(r.user_id));
      members.set(String(r.captain_id), list);
    }
  }
  const allIds = [...new Set([...members.values()].flat())];
  const names = new Map<string, string>();
  if (allIds.length) {
    const pr = await admin.from("profiles").select("id,first_name,last_name").in("id", allIds);
    if (pr.error) return { error: SET_RATING_ERRORS.failed };
    for (const p of (pr.data ?? []) as Array<{ id: string; first_name: string | null; last_name: string | null }>) names.set(String(p.id), profileDisplayName(p.first_name, p.last_name));
  }
  const ratings = await loadExactRatings(admin, allIds, { includeManual: true });
  const eligibility = await loadEligibility(admin, allIds, await loadBands(admin));

  const players: BoardPlayer[] = [];
  const seen = new Set<string>();
  for (const t of teams) {
    for (const uid of members.get(String(t.id)) ?? []) {
      if (seen.has(uid)) continue;
      seen.add(uid);
      const r = ratings.get(uid);
      const rated = !!r && (r.manual === true || (r.ratedGames ?? 0) > 0);
      players.push({ user_id: uid, name: names.get(uid) ?? "Player", team_id: String(t.id), team_name: String(t.team_name ?? "Team"), rating: r ? r.exact : null, rated, manual: r?.manual === true, ...(eligibility.get(uid) ?? eligibilityFor("self", null)) });
    }
  }
  players.sort((a, b) => Number(a.rated) - Number(b.rated) || a.team_name.localeCompare(b.team_name) || a.name.localeCompare(b.name));

  const seeded = seedTeams(teams.map((t) => ({ id: String(t.id), team_name: String(t.team_name ?? "Team"), user_ids: members.get(String(t.id)) ?? [] })), ratings);
  const avg = new Map(seeded.map((s) => [s.id, s.team_avg]));
  const out: BoardTeam[] = teams.map((t) => {
    const mine = players.filter((p) => p.team_id === String(t.id));
    return { team_id: String(t.id), team_name: String(t.team_name ?? "Team"), players: (members.get(String(t.id)) ?? []).length, rated_players: mine.filter((p) => p.rated).length, average: avg.get(String(t.id)) ?? null };
  });
  out.sort((a, b) => (b.average ?? -1) - (a.average ?? -1) || a.team_name.localeCompare(b.team_name));
  return { players, teams: out, rated_count: players.filter((p) => p.rated).length, total: players.length };
}

export type TournamentChoice = { id: string; title: string; slug: string | null; is_active: boolean; is_test: boolean };

/** Newest first. The default is the newest tournament that is not a test one. */
export async function loadTournamentChoices(admin: Db): Promise<{ tournaments: TournamentChoice[]; default_id: string | null } | { error: string }> {
  const res = await admin.from("tournaments").select("id,title,slug,is_active,created_at").order("created_at", { ascending: false }).limit(100);
  if (res.error) return { error: SET_RATING_ERRORS.failed };
  const list = ((res.data ?? []) as Array<{ id: string; title: string | null; slug: string | null; is_active: boolean | null }>).map((t) => ({
    id: String(t.id),
    title: String(t.title ?? "Tournament"),
    slug: t.slug ?? null,
    is_active: t.is_active === true,
    is_test: isTestTournamentSlug(t.slug),
  }));
  return { tournaments: list, default_id: (list.find((t) => !t.is_test) ?? list[0])?.id ?? null };
}
