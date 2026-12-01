/**
 * The Home calendar's day view, as pure functions (no React, no `@/` imports, so the root tests run them).
 *
 * One week of data arrives in one response (/api/home/calendar-week). This file puts every item on its EASTERN calendar day and, per
 * day, into the three groups the screen shows, each in time order:
 *   Yours        games I have joined or host, with my status
 *   Open pickups scheduled pickups in my area that I have not joined
 *   Tournaments  live or upcoming tournaments that day
 * and says which days get a dot, and which a stronger one (I have joined something).
 */
import { isFinished, isStale, type TournamentListItem } from "./tournamentEntryCore";

export type DateKey = string;

export type WeekMine = {
  id: string;
  title: string | null;
  start_at: string;
  time_tbd: boolean;
  location_text: string | null;
  my_status: string;
  capacity: number;
};
export type WeekOpen = {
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
export type WeekData = { mine: WeekMine[]; open: WeekOpen[]; tournaments: TournamentListItem[] };
export const EMPTY_WEEK: WeekData = { mine: [], open: [], tournaments: [] };

export type DayView = { yours: WeekMine[]; open: WeekOpen[]; tournaments: TournamentListItem[] };
export const EMPTY_DAY: DayView = { yours: [], open: [], tournaments: [] };

const ET = "America/New_York";
const fmt = new Intl.DateTimeFormat("en-US", { timeZone: ET, year: "numeric", month: "2-digit", day: "2-digit" });

/** Eastern calendar day as YYYY-MM-DD, or null for a missing or invalid time. */
export function easternDay(value: string | number | Date | null | undefined): DateKey | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return null;
  const parts = fmt.formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

const isCanceled = (status: string | null | undefined) => /^cancel(l)?ed$/i.test((status ?? "").trim());
const startMs = (iso: string) => {
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : Number.MAX_SAFE_INTEGER;
};
const byTime = <T extends { start_at: string | null }>(a: T, b: T) => startMs(a.start_at ?? "") - startMs(b.start_at ?? "");

/**
 * Group a week by Eastern day. Canceled games never show. A tournament sits on the day it starts; one being played right now sits on
 * today (so a multi-day or late-running event is still found), and a finished or forgotten one is left out.
 */
export function groupWeek(data: WeekData, now: number, extraMine: readonly WeekMine[] = []): Map<DateKey, DayView> {
  const days = new Map<DateKey, DayView>();
  const day = (k: DateKey) => {
    let v = days.get(k);
    if (!v) {
      v = { yours: [], open: [], tournaments: [] };
      days.set(k, v);
    }
    return v;
  };
  const seen = new Set<string>();
  for (const g of [...data.mine, ...extraMine]) {
    if (seen.has(g.id)) continue;
    const k = easternDay(g.start_at);
    if (!k || isCanceled(g.my_status)) continue;
    seen.add(g.id);
    day(k).yours.push(g);
  }
  for (const g of data.open) {
    if (seen.has(g.id)) continue;
    const k = easternDay(g.start_at);
    if (!k || isCanceled(g.status)) continue;
    day(k).open.push(g);
  }
  const today = easternDay(now);
  for (const t of data.tournaments) {
    if (isFinished(t, now) || isStale(t, now)) continue;
    const k = t.live ? today : easternDay(t.start_at);
    if (!k) continue;
    day(k).tournaments.push(t);
  }
  for (const v of days.values()) {
    v.yours.sort(byTime);
    v.open.sort(byTime);
    v.tournaments.sort((a, b) => Number(b.live) - Number(a.live) || byTime(a, b));
  }
  return days;
}

export type DayMark = "none" | "some" | "joined";

/** A dot when anything is on the day; the stronger dot when I have joined (or host) something. */
export function dayMark(view: DayView | undefined): DayMark {
  if (!view) return "none";
  if (view.yours.length > 0) return "joined";
  if (view.open.length > 0 || view.tournaments.length > 0) return "some";
  return "none";
}

export const dayIsEmpty = (view: DayView | undefined): boolean => dayMark(view) === "none";

/** "Hosting", "Going", "Waitlisted", "Payment pending", "Spot offered". */
export function yoursStatusLabel(myStatus: string): string {
  switch (myStatus) {
    case "hosting":
      return "Hosting";
    case "confirmed":
      return "Going";
    case "pending_payment":
      return "Payment pending";
    case "waitlist":
    case "standby":
      return "Waitlisted";
    case "pending_confirm":
      return "Spot offered";
    default:
      return "Joined";
  }
}

/** What an open pickup says about space: "6 spots left", "1 spot left", or "Full · waitlist". */
export function openSpotsLabel(spotsLeft: number): string {
  if (spotsLeft <= 0) return "Full · waitlist";
  return `${spotsLeft} ${spotsLeft === 1 ? "spot" : "spots"} left`;
}

export type OpenAction = "join" | "waitlist" | "view";

/**
 * Join runs the existing join flow only for a run that takes sign-ups now (status active, time set). A run still being planned is
 * an availability poll, so it just opens. A full run offers the waitlist.
 */
export function openAction(o: Pick<WeekOpen, "status" | "time_tbd" | "spots_left">): OpenAction {
  if (o.status !== "active" || o.time_tbd) return "view";
  return o.spots_left > 0 ? "join" : "waitlist";
}

export const EMPTY_DAY_TITLE = "No pickups yet today";
export const emptyDayTitle = (isToday: boolean): string => (isToday ? EMPTY_DAY_TITLE : "No pickups yet this day");
