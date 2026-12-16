import type { SupabaseClient } from "@supabase/supabase-js";
import { projectKnockout, STAGE_LABEL, isKnockoutStage, type BracketMatch } from "@/lib/tournament/bracketLogic";
import { publicPersonName } from "@/lib/tournament/displayNames";
import { FINISHED_VISIBLE_MS } from "@/lib/tournament/finishedGrace";
import { rankGroupWithNotes, type GroupMatchLike, type StandingLike } from "@/lib/tournament/knockoutPairing";
import { loadPublicBracket, type PublicBracket } from "@/lib/tournament/publicBracket";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";

/**
 * The public, no-login live page for one tournament (/tournament/[slug]). Everything on it comes from this one function, which builds the
 * answer field by field from the allow-listed public bracket (lib/tournament/publicBracket.ts) and the group names. It never returns:
 * a raw rating, a seed or average (the open page does not show them at all), a draw pot, an Instagram handle, a captain name, a payment
 * field, or a full name. Team names, player counts, scores and "First L." names are all a visitor ever gets.
 */

export type LiveLabel = "Live" | "Up next" | "Final" | "Later";

export type LiveRow = { team: string; played: number; won: number; drawn: number; lost: number; goalDifference: number; goalsFor: number; points: number; byDraw: boolean };
export type LiveMatch = { id: string; a: string; b: string; scoreA: number | null; scoreB: number | null; label: LiveLabel; penalties: string | null; group: string | null };
export type LiveGroup = { name: string; rows: LiveRow[]; note: string | null };
export type LiveRound = { label: string; matches: LiveMatch[] };
export type LiveKnockoutSlot = { id: string; a: string; b: string; scoreA: number | null; scoreB: number | null; label: LiveLabel | "Waiting"; penalties: string | null; bye: boolean };
export type LiveKnockoutRound = { label: string; slots: LiveKnockoutSlot[] };

export type LiveTournament = {
  state: "ok";
  slug: string;
  title: string;
  startAt: string | null;
  /** "Sat, Dec 12, 2026 at 10:00 AM EST" */
  startEastern: string | null;
  venue: string | null;
  /** Plain words: "Open for teams", "Group stage", "Knockout stage", "Finished", or "Not public yet (only you can see this)". */
  status: string;
  phase: "registration" | "groups" | "knockout" | "finished";
  /** Before the draw: team names and player counts only. */
  registered: { name: string; players: number }[];
  groups: LiveGroup[];
  rounds: LiveRound[];
  knockout: LiveKnockoutRound[];
  champion: string | null;
  topScorers: { name: string; goals: number }[];
  /** Finished tournaments only: when the results stop showing (24 hours after the final). */
  visibleUntil: string | null;
  generatedAt: string;
};
export type LivePageResult = LiveTournament | { state: "not_found" } | { state: "ended"; title: string } | { state: "canceled"; title: string };

type Raw = Record<string, unknown>;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export function easternText(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const date = d.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", year: "numeric" });
  const time = d.toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  return `${date} at ${time}`;
}

/** The slug as people type it: trimmed and lower case. */
export function cleanSlug(raw: unknown): string {
  return typeof raw === "string" ? raw.trim().toLowerCase().slice(0, 120) : "";
}

export async function loadLivePage(admin: SupabaseClient, rawSlug: string, opts: { isAdmin?: boolean; now?: number } = {}): Promise<LivePageResult> {
  const now = opts.now ?? Date.now();
  const slug = cleanSlug(rawSlug);
  if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) return { state: "not_found" };
  // A test- tournament answers exactly like one that does not exist, for everyone but staff.
  if (isTestTournamentSlug(slug) && opts.isAdmin !== true) return { state: "not_found" };

  const t = await admin.from("tournaments").select("id,slug,title,start_at,venue,is_active,canceled_at").eq("slug", slug).maybeSingle();
  if (t.error || !t.data) return { state: "not_found" };
  const row = t.data as Raw;
  const tid = String(row.id);
  const title = str(row.title) ?? "Tournament";

  const matchRows = await admin.from("tournament_matches").select("id,stage,completed_at,is_bye").eq("tournament_id", tid);
  const final = ((matchRows.data ?? []) as Raw[]).find((m) => m.stage === "final" && m.is_bye !== true && str(m.completed_at));
  const finalAt = final ? str(final.completed_at) : null;
  const active = row.is_active === true;
  const canceled = str(row.canceled_at) != null;
  const isAdmin = opts.isAdmin === true;

  if (canceled && !isAdmin) return { state: "canceled", title };
  let visibleUntil: string | null = null;
  if (!active) {
    if (finalAt) {
      const until = new Date(finalAt).getTime() + FINISHED_VISIBLE_MS;
      visibleUntil = new Date(until).toISOString();
      if (now > until && !isAdmin) return { state: "ended", title };
    } else if (!isAdmin) {
      // Not switched on and never finished: a draft. It does not exist for the public.
      return { state: "not_found" };
    }
  }

  const loaded = await loadPublicBracket(admin, tid);
  if (!loaded.ok) return { state: "not_found" };
  const b: PublicBracket = loaded.bracket;

  const [groupsRes, roundsRes, membersRes] = await Promise.all([
    admin.from("tournament_groups").select("id,group_name").eq("tournament_id", tid),
    admin.from("tournament_matches").select("id,round_number").eq("tournament_id", tid),
    admin.from("tournament_group_members").select("team_id,tiebreak_draw").eq("tournament_id", tid),
  ]);
  const groupName = new Map<string, string>(((groupsRes.data ?? []) as Raw[]).map((g) => [String(g.id), str(g.group_name) ?? "Group"]));
  // round_number may not exist in the database yet: then matches are shown in the order they were made.
  const roundOf = new Map<string, number>();
  if (!roundsRes.error) for (const r of (roundsRes.data ?? []) as Raw[]) if (r.round_number != null && Number.isFinite(Number(r.round_number))) roundOf.set(String(r.id), Number(r.round_number));
  const drawOf = new Map<string, number>();
  if (!membersRes.error) for (const r of (membersRes.data ?? []) as Raw[]) if (r.tiebreak_draw != null && Number.isFinite(Number(r.tiebreak_draw))) drawOf.set(String(r.team_id), Number(r.tiebreak_draw));

  const teamName = new Map(b.teams.map((x) => [x.id, x.team_name]));
  const nameOf = (id: string | null): string => (id ? (teamName.get(id) ?? "Team") : "To be decided");
  const drawn = b.standings.length > 0;
  const hasKnockout = b.matches.some((m) => isKnockoutStage(m.stage));

  // ---- group tables, in the server's order (points, goal difference, goals, head-to-head, then the stored draw) ----
  const groups: LiveGroup[] = [];
  const byGroup = new Map<string, typeof b.standings>();
  for (const s of b.standings) byGroup.set(s.group_id, [...(byGroup.get(s.group_id) ?? []), s]);
  const groupMatches = b.matches.filter((m) => m.stage === "group");
  for (const [gid, rows] of [...byGroup].sort((x, y) => (groupName.get(x[0]) ?? "").localeCompare(groupName.get(y[0]) ?? ""))) {
    const members: (StandingLike & { group_id: string })[] = rows.map((r) => ({ ...r, tiebreak_draw: drawOf.get(r.team_id) ?? null }));
    const ids = new Set(rows.map((r) => r.team_id));
    const gm: GroupMatchLike[] = groupMatches.filter((m) => m.team_a_id && m.team_b_id && ids.has(m.team_a_id) && ids.has(m.team_b_id));
    const ranked = rankGroupWithNotes(members, gm);
    const live: LiveRow[] = ranked.order.map((m) => {
      const r = rows.find((x) => x.team_id === m.team_id)!;
      return { team: nameOf(r.team_id), played: r.wins + r.draws + r.losses, won: r.wins, drawn: r.draws, lost: r.losses, goalDifference: r.goal_difference, goalsFor: r.goals_for, points: r.points, byDraw: ranked.decidedByDraw.has(r.team_id) };
    });
    const tied = live.filter((r) => r.byDraw).map((r) => r.team);
    groups.push({
      name: `Group ${groupName.get(gid) ?? ""}`.trim(),
      rows: live,
      note: tied.length ? `${tied.join(" and ")} finished level on everything, so their places were decided by the draw made before the tournament.` : null,
    });
  }

  // ---- group matches by round, with a label ----
  const unscored = groupMatches.filter((m) => !m.is_bye && !m.completed_at);
  const keyOf = (m: { id: string; match_number: number }) => roundOf.get(m.id) ?? 0;
  const nextRound = unscored.length ? Math.min(...unscored.map(keyOf)) : null;
  const labelFor = (m: { status: string; started_at: string | null; completed_at: string | null }, round: number | null, isNextRound: boolean): LiveLabel =>
    m.completed_at ? "Final" : m.started_at ? "Live" : round !== null && isNextRound ? "Up next" : "Later";
  const toLive = (m: (typeof groupMatches)[number], isNext: boolean): LiveMatch => ({
    id: m.id,
    a: nameOf(m.team_a_id),
    b: nameOf(m.team_b_id),
    scoreA: m.score_a,
    scoreB: m.score_b,
    label: labelFor(m, 0, isNext),
    penalties: null,
    group: m.group_name ? `Group ${m.group_name}` : null,
  });
  const roundMap = new Map<number, LiveMatch[]>();
  for (const m of groupMatches.filter((x) => !x.is_bye)) {
    const r = keyOf(m);
    roundMap.set(r, [...(roundMap.get(r) ?? []), toLive(m, nextRound !== null && r === nextRound)]);
  }
  const rounds: LiveRound[] = [...roundMap]
    .sort((x, y) => x[0] - y[0])
    .map(([r, ms]) => ({ label: r > 0 ? `Round ${r}` : "Group matches", matches: ms.sort((p, q) => (p.group ?? "").localeCompare(q.group ?? "")) }));

  // ---- knockout, as it fills in ----
  const koMatches = b.matches.filter((m) => isKnockoutStage(m.stage)) as BracketMatch[];
  const projected = projectKnockout(koMatches);
  const openKo = projected.flatMap((r) => r.slots).filter((s) => s.match && !s.match.completed_at && !s.is_bye && s.team_a_id && s.team_b_id && !s.match.started_at);
  const firstOpenStage = openKo.length ? projected.find((r) => r.slots.some((s) => openKo.includes(s)))?.stage : null;
  const knockout: LiveKnockoutRound[] = projected.map((r) => ({
    label: STAGE_LABEL[r.stage],
    slots: r.slots.map((s) => {
      const m = s.match;
      const pub = m ? b.matches.find((x) => x.id === m.id) : null;
      const label: LiveLabel | "Waiting" = !s.complete ? "Waiting" : m?.completed_at ? "Final" : m?.started_at ? "Live" : r.stage === firstOpenStage ? "Up next" : "Later";
      return {
        id: m?.id ?? `slot:${s.stage}:${s.slot}`,
        a: s.team_a_id ? nameOf(s.team_a_id) : (s.label_a ?? "To be decided"),
        b: s.is_bye ? "Bye" : s.team_b_id ? nameOf(s.team_b_id) : (s.label_b ?? "To be decided"),
        scoreA: m?.score_a ?? null,
        scoreB: m?.score_b ?? null,
        label,
        penalties: pub?.won_on_penalties && m?.winner_id ? `${nameOf(m.winner_id)} won on penalties` : null,
        bye: s.is_bye,
      };
    }),
  }));
  const finalSlot = projected.find((r) => r.stage === "final")?.slots[0];
  const champion = finalSlot?.match?.completed_at && finalSlot.winner ? nameOf(finalSlot.winner) : null;

  // ---- top scorers, always "First L." ----
  const scorers = new Map<string, number>();
  for (const s of b.top_scorers) {
    const n = publicPersonName(s.scorer_name);
    scorers.set(n, (scorers.get(n) ?? 0) + s.goals);
  }
  const topScorers = [...scorers].map(([name, goals]) => ({ name, goals })).sort((x, y) => y.goals - x.goals || x.name.localeCompare(y.name)).slice(0, 10);

  const finished = !active && finalAt != null && !canceled;
  const phase: LiveTournament["phase"] = finished ? "finished" : hasKnockout ? "knockout" : drawn ? "groups" : "registration";
  const status = !active && !finished ? "Not public yet (only you can see this)" : finished ? "Finished" : phase === "knockout" ? "Knockout stage" : phase === "groups" ? "Group stage" : "Open for teams";

  return {
    state: "ok",
    slug,
    title,
    startAt: str(row.start_at),
    startEastern: easternText(str(row.start_at)),
    venue: str(row.venue),
    status,
    phase,
    registered: drawn ? [] : b.teams.map((x) => ({ name: x.team_name, players: x.roster_count })).sort((p, q) => p.name.localeCompare(q.name)),
    groups,
    rounds,
    knockout,
    champion,
    topScorers,
    visibleUntil,
    generatedAt: new Date(now).toISOString(),
  };
}
