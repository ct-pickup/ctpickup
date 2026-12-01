import type { SupabaseClient } from "@supabase/supabase-js";
import { loadRegionRuns } from "@/lib/pickup/regionRunsList";
import { fetchRunTimeTbdIds } from "@/lib/pickup/runTimeTbd";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";
import { summarizeTournaments, type TournamentListItem } from "@/lib/tournament/tournamentList";

/**
 * Everything the Home calendar needs for one visible week, in one response (GET /api/home/calendar-week). Every field is allow-listed
 * below: no private location, no player names, no payment records. `fee_cents` rides along on open pickups ONLY because the existing
 * join flow asks for it to word its photo package prompt; the calendar never shows it.
 *
 * Rules, all inherited rather than rewritten:
 *   open pickups   the Games tab's own list (loadRegionRuns): the player's region, drive range and invite-only rules; canceled and
 *                  completed runs are not in it.
 *   mine           the player's RSVPs (confirmed, payment pending, waitlist) and runs they host, canceled runs left out.
 *   tournaments    active, not canceled, slug not starting with test-; the tournament list's own facts (live, has a bracket).
 *   hidden runs    a run linked to a tournament match (tournament_match_runs) is never returned, whatever its status.
 */

export const MINE_RSVP_STATUSES = ["confirmed", "pending_payment", "waitlist", "standby", "pending_confirm"] as const;
export const MAX_SPAN_DAYS = 14;

export type MineItem = {
  id: string;
  title: string | null;
  start_at: string;
  time_tbd: boolean;
  location_text: string | null;
  /** My RSVP status, or "hosting". */
  my_status: string;
  capacity: number;
};
export type OpenItem = {
  id: string;
  title: string | null;
  start_at: string;
  time_tbd: boolean;
  location_text: string | null;
  status: string;
  capacity: number;
  spots_left: number;
  fee_cents: number;
};
export type WeekPayload = { from: string; to: string; mine: MineItem[]; open: OpenItem[]; tournaments: TournamentListItem[] };

const DAY_MS = 86_400_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The UTC window that surely holds every Eastern day from `from` to `to` (an Eastern day starts at 04:00 or 05:00 UTC and ends before 06:00 UTC the next day). */
export function weekWindow(from: string, to: string): { lo: string; hi: string } | null {
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) return null;
  const a = Date.parse(`${from}T00:00:00Z`);
  const b = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b < a || (b - a) / DAY_MS > MAX_SPAN_DAYS - 1) return null;
  return { lo: new Date(a).toISOString(), hi: new Date(b + DAY_MS + 6 * 3_600_000).toISOString() };
}

const inWindow = (iso: string | null | undefined, w: { lo: string; hi: string }) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) && t >= Date.parse(w.lo) && t <= Date.parse(w.hi);
};

async function hiddenRunIds(admin: SupabaseClient, ids: readonly string[]): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const r = await admin.from("tournament_match_runs").select("run_id").in("run_id", [...ids]);
  if (r.error) return new Set(); // table not there yet: nothing is hidden because nothing exists
  return new Set(((r.data ?? []) as { run_id: string }[]).map((x) => String(x.run_id)));
}

async function locationText(admin: SupabaseClient, ids: readonly string[]): Promise<Map<string, string | null>> {
  const out = new Map<string, string | null>();
  if (!ids.length) return out;
  const r = await admin.from("pickup_runs").select("id,location_text").in("id", [...ids]);
  for (const row of (r.data ?? []) as { id: string; location_text?: string | null }[]) out.set(String(row.id), str(row.location_text));
  return out;
}

export async function loadCalendarWeek(
  admin: SupabaseClient,
  input: { userId: string; token: string; hubRegion: string; from: string; to: string; approved: boolean },
): Promise<{ ok: true; payload: WeekPayload } | { ok: false; error: string; status: number }> {
  const w = weekWindow(input.from, input.to);
  if (!w) return { ok: false, error: "from and to must be YYYY-MM-DD, at most 14 days apart", status: 400 };

  // 1. my games
  const rsvp = await admin.from("pickup_run_rsvps").select("run_id,status").eq("user_id", input.userId).in("status", [...MINE_RSVP_STATUSES]).limit(500);
  if (rsvp.error) return { ok: false, error: "Could not load your games.", status: 500 };
  const myStatus = new Map<string, string>();
  for (const r of (rsvp.data ?? []) as { run_id: string | null; status: string }[]) if (r.run_id) myStatus.set(String(r.run_id), String(r.status));
  const ids = [...myStatus.keys()];
  const cols = "id,title,start_at,location_text,capacity,status,created_by";
  const joinedRuns = ids.length
    ? await admin.from("pickup_runs").select(cols).in("id", ids).gte("start_at", w.lo).lte("start_at", w.hi).order("start_at", { ascending: true }).limit(100)
    : { data: [] as unknown[], error: null };
  const hostedRuns = await admin.from("pickup_runs").select(cols).eq("created_by", input.userId).gte("start_at", w.lo).lte("start_at", w.hi).order("start_at", { ascending: true }).limit(100);
  if (joinedRuns.error || hostedRuns.error) return { ok: false, error: "Could not load your games.", status: 500 };
  type MineRun = { id: string; title: string | null; start_at: string; location_text?: string | null; capacity: number | null; status: string | null; created_by: string | null };
  const runs = {
    data: [...new Map([...((joinedRuns.data ?? []) as MineRun[]), ...((hostedRuns.data ?? []) as MineRun[])].map((r) => [String(r.id), r])).values()].filter(
      (r) => !/^cancel(l)?ed$/i.test(String(r.status ?? "").trim()),
    ),
  };

  // 2. open pickups: the Games tab's list for this region
  const region = await loadRegionRuns(admin, input.hubRegion, input.token);
  if (!region.ok) return { ok: false, error: "Could not load pickups.", status: 500 };
  const openRows = region.runs.filter((r) => inWindow(r.start_at, w) && !myStatus.has(r.id));

  const hidden = await hiddenRunIds(admin, [...runs.data.map((r) => String(r.id)), ...openRows.map((r) => r.id)]);
  const mineRows = runs.data.filter((r) => !hidden.has(String(r.id)));
  const hostedIds = new Set(mineRows.map((r) => String(r.id)));
  const openVisible = openRows.filter((r) => !hidden.has(r.id) && !hostedIds.has(r.id));
  const tbd = await fetchRunTimeTbdIds(admin, mineRows.map((r) => String(r.id)));
  const locs = await locationText(admin, openVisible.map((r) => r.id));

  const mine: MineItem[] = mineRows.map((r) => ({
    id: String(r.id),
    title: r.title ?? null,
    start_at: String(r.start_at),
    time_tbd: tbd.has(String(r.id)),
    location_text: str(r.location_text),
    my_status: myStatus.get(String(r.id)) ?? "hosting",
    capacity: Number(r.capacity ?? 0),
  }));
  const open: OpenItem[] = openVisible.map((r) => ({
    id: r.id,
    title: r.title,
    start_at: String(r.start_at),
    time_tbd: r.time_tbd,
    location_text: locs.get(r.id) ?? null,
    status: r.status,
    capacity: r.capacity,
    spots_left: Math.max(0, r.capacity - r.confirmed_count),
    fee_cents: r.fee_cents,
  }));

  // 3. tournaments
  const tournaments = input.approved ? await loadWeekTournaments(admin, w) : [];
  return { ok: true, payload: { from: input.from, to: input.to, mine, open, tournaments } };
}

type Raw = Record<string, unknown>;

/** Live and upcoming tournaments that start in the window, or are being played now. Never a test- tournament, an inactive or a canceled one. */
export async function loadWeekTournaments(admin: SupabaseClient, w: { lo: string; hi: string }): Promise<TournamentListItem[]> {
  const t = await admin
    .from("tournaments")
    .select("id, title, slug, start_at, venue, service_region, is_active, canceled_at")
    .eq("is_active", true)
    .is("canceled_at", null)
    .order("start_at", { ascending: true })
    .limit(20);
  if (t.error) return [];
  const rows = ((t.data ?? []) as Raw[]).filter((r) => !isTestTournamentSlug(typeof r.slug === "string" ? r.slug : null) && r.is_active === true && r.canceled_at == null);
  if (!rows.length) return [];
  const m = await admin
    .from("tournament_matches")
    .select("tournament_id, stage, is_bye, started_at, completed_at")
    .in("tournament_id", rows.map((r) => String(r.id)));
  if (m.error) return [];
  const items = summarizeTournaments(rows, (m.data ?? []) as Raw[]);
  return items.filter((i) => i.live || inWindow(i.start_at, w));
}
