import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";

const h = vi.hoisted(() => ({ db: null as unknown, user: "me" }));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return {
    getSupabaseAdmin: () => ({ ...fakeClient(h.db as never), auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) } }),
    getSupabaseAnon: () => ({ auth: { getUser: async (t: string) => (t === "bad" ? { data: { user: null }, error: { message: "bad" } } : { data: { user: { id: h.user } }, error: null }) } }),
  };
});

import { GET } from "../../app/api/home/calendar-week/route";
import { GET as regionRunsGet } from "../../app/api/pickup/region-runs/route";
import { weekWindow } from "../../lib/home/calendarWeek";
import {
  EMPTY_DAY,
  dayMark,
  easternDay,
  emptyDayTitle,
  groupWeek,
  openAction,
  openSpotsLabel,
  yoursStatusLabel,
  type WeekData,
  type WeekMine,
  type WeekOpen,
} from "../../mobile/lib/homeCalendarDay";
import { createWeekCache } from "../../mobile/lib/homeWeekCache";
import type { TournamentListItem } from "../../mobile/lib/tournamentEntryCore";

const NOW = Date.parse("2026-11-14T15:00:00Z"); // Saturday 10:00 AM Eastern
const mine = (id: string, start_at: string, my_status = "confirmed"): WeekMine => ({ id, title: id, start_at, time_tbd: false, location_text: "Field A, Town", my_status, capacity: 10 });
const open = (id: string, start_at: string, o: Partial<WeekOpen> = {}): WeekOpen => ({ id, title: id, start_at, time_tbd: false, location_text: "Field B, Town", status: "active", capacity: 10, spots_left: 4, fee_cents: 1500, ...o });
const tour = (id: string, start_at: string | null, o: Partial<TournamentListItem> = {}): TournamentListItem => ({ id, title: id, start_at, venue: "Park", service_region: "CT", live: false, has_bracket: false, final_completed_at: null, ...o });
const week = (o: Partial<WeekData> = {}): WeekData => ({ mine: [], open: [], tournaments: [], ...o });

describe("1. three groups, in time order", () => {
  it("puts Yours, Open pickups and Tournaments on the day, each earliest first", () => {
    const d = groupWeek(
      week({
        mine: [mine("m2", "2026-11-14T23:00:00Z"), mine("m1", "2026-11-14T17:00:00Z", "waitlist")],
        open: [open("o2", "2026-11-14T22:00:00Z"), open("o1", "2026-11-14T16:00:00Z")],
        tournaments: [tour("t2", "2026-11-14T20:00:00Z"), tour("t1", "2026-11-14T18:00:00Z")],
      }),
      NOW,
    ).get("2026-11-14")!;
    expect(d.yours.map((g) => g.id)).toEqual(["m1", "m2"]);
    expect(d.open.map((g) => g.id)).toEqual(["o1", "o2"]);
    expect(d.tournaments.map((g) => g.id)).toEqual(["t1", "t2"]);
  });

  it("a game I joined is never also listed as open", () => {
    const d = groupWeek(week({ mine: [mine("a", "2026-11-14T17:00:00Z")], open: [open("a", "2026-11-14T17:00:00Z"), open("b", "2026-11-14T18:00:00Z")] }), NOW).get("2026-11-14")!;
    expect(d.yours.map((g) => g.id)).toEqual(["a"]);
    expect(d.open.map((g) => g.id)).toEqual(["b"]);
  });

  it("status words: going, waitlisted, payment pending, hosting", () => {
    expect([yoursStatusLabel("confirmed"), yoursStatusLabel("waitlist"), yoursStatusLabel("standby"), yoursStatusLabel("pending_payment"), yoursStatusLabel("hosting"), yoursStatusLabel("pending_confirm")]).toEqual(["Going", "Waitlisted", "Waitlisted", "Payment pending", "Hosting", "Spot offered"]);
  });

  it("open pickups say spots left, or full with the waitlist; Join only runs the join flow for a run taking sign-ups", () => {
    expect(openSpotsLabel(6)).toBe("6 spots left");
    expect(openSpotsLabel(1)).toBe("1 spot left");
    expect(openSpotsLabel(0)).toBe("Full · waitlist");
    expect(openAction({ status: "active", time_tbd: false, spots_left: 3 })).toBe("join");
    expect(openAction({ status: "active", time_tbd: false, spots_left: 0 })).toBe("waitlist");
    expect(openAction({ status: "planning", time_tbd: false, spots_left: 3 })).toBe("view");
    expect(openAction({ status: "active", time_tbd: true, spots_left: 3 })).toBe("view");
  });
});

describe("2. dots", () => {
  it("none for an empty day, a dot when anything is on, a stronger dot when I have joined something", () => {
    const days = groupWeek(
      week({ mine: [mine("m", "2026-11-16T17:00:00Z")], open: [open("o", "2026-11-15T17:00:00Z")], tournaments: [tour("t", "2026-11-17T17:00:00Z")] }),
      NOW,
    );
    expect(dayMark(days.get("2026-11-14"))).toBe("none");
    expect(dayMark(days.get("2026-11-15"))).toBe("some");
    expect(dayMark(days.get("2026-11-16"))).toBe("joined");
    expect(dayMark(days.get("2026-11-17"))).toBe("some");
    expect(dayMark(undefined)).toBe("none");
  });
  it("joined wins over open on the same day", () => {
    const days = groupWeek(week({ mine: [mine("m", "2026-11-16T17:00:00Z")], open: [open("o", "2026-11-16T18:00:00Z")] }), NOW);
    expect(dayMark(days.get("2026-11-16"))).toBe("joined");
  });
  it("the week strip draws two different dots from the mark", () => {
    const src = readFileSync("mobile/components/home/HomeCalendar.tsx", "utf8");
    expect(src).toContain('mark === "joined"');
    expect(src).toContain("cardDotSome");
    expect(src).toContain("dotSome");
  });
});

describe("3. rules: canceled, hidden, test and inactive things never show", () => {
  it("a canceled game never shows, on any group", () => {
    const d = groupWeek(week({ mine: [mine("m", "2026-11-14T17:00:00Z", "canceled")], open: [open("o", "2026-11-14T17:00:00Z", { status: "canceled" }), open("o2", "2026-11-14T17:00:00Z", { status: "cancelled" })] }), NOW);
    expect(d.get("2026-11-14")).toBeUndefined();
  });
  it("a finished or forgotten tournament is left out; a live one sits on today", () => {
    const d = groupWeek(
      week({
        tournaments: [
          tour("done", "2026-11-12T17:00:00Z", { final_completed_at: "2026-11-12T20:00:00Z" }),
          tour("stale", "2026-10-01T17:00:00Z"),
          tour("live", "2026-11-13T17:00:00Z", { live: true, has_bracket: true }),
        ],
      }),
      NOW,
    );
    expect(d.get("2026-11-14")!.tournaments.map((t) => t.id)).toEqual(["live"]);
    expect(d.has("2026-11-12")).toBe(false);
  });
});

describe("4. Eastern time decides the day, near midnight and across the clock change", () => {
  it.each([
    ["2026-11-14T04:59:59Z", "2026-11-13"], // 11:59:59 PM EST the night before
    ["2026-11-14T05:00:00Z", "2026-11-14"], // midnight EST
    ["2026-11-15T04:59:00Z", "2026-11-14"], // 11:59 PM EST
    ["2026-07-04T03:59:00Z", "2026-07-03"], // 11:59 PM EDT
    ["2026-07-04T04:00:00Z", "2026-07-04"], // midnight EDT
    ["2026-03-08T04:59:00Z", "2026-03-07"], // the night before the clock change
    ["2026-03-08T05:00:00Z", "2026-03-08"],
    ["2026-11-01T03:59:00Z", "2026-10-31"], // the night before it changes back
    ["2026-11-01T04:00:00Z", "2026-11-01"],
  ])("%s is %s in Eastern time", (iso, day) => {
    expect(easternDay(iso)).toBe(day);
  });
  it("a 9 PM Eastern game belongs to that evening even though it is the next day in UTC", () => {
    const d = groupWeek(week({ open: [open("late", "2026-11-15T02:00:00Z"), open("early", "2026-11-14T14:00:00Z")] }), NOW);
    expect(d.get("2026-11-14")!.open.map((o) => o.id)).toEqual(["early", "late"]);
    expect(d.has("2026-11-15")).toBe(false);
  });
  it("a missing or invalid time is skipped, never crashes", () => {
    expect(easternDay(null)).toBeNull();
    expect(easternDay("not a date")).toBeNull();
    expect(groupWeek(week({ open: [open("x", "nope")] }), NOW).size).toBe(0);
  });
  it("the week window for the server holds every Eastern day asked for", () => {
    const w = weekWindow("2026-11-08", "2026-11-14")!;
    expect(Date.parse(w.lo)).toBeLessThanOrEqual(Date.parse("2026-11-08T05:00:00Z"));
    expect(Date.parse(w.hi)).toBeGreaterThanOrEqual(Date.parse("2026-11-15T04:59:59Z"));
    expect(weekWindow("2026-11-08", "2026-11-30")).toBeNull();
    expect(weekWindow("2026-11-14", "2026-11-08")).toBeNull();
    expect(weekWindow("nope", "2026-11-08")).toBeNull();
  });
});

describe("5. one request per week, cached", () => {
  it("asks once for a week however many days are tapped, serves fresh data without asking, and refreshes stale data quietly", async () => {
    let calls = 0;
    let clock = 1000;
    const cache = createWeekCache<{ from: string; to: string }>({ fetcher: async () => { calls++; return week({ open: [open("o", "2026-11-14T17:00:00Z")] }); }, keyOf: (a) => `${a.from}|${a.to}`, ttlMs: 60_000, now: () => clock });
    const args = { from: "2026-11-08", to: "2026-11-14" };
    expect(cache.ensure(args)).toMatchObject({ data: null, fetching: true });
    cache.ensure(args); // a second caller while the first is in flight: no second request
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(1);
    for (let i = 0; i < 7; i++) expect(cache.ensure(args)).toMatchObject({ fetching: false }); // seven taps on seven days
    expect(calls).toBe(1);
    expect(cache.peek(args)!.open).toHaveLength(1);
    clock += 61_000; // stale: shown at once, refreshed in the background
    const stale = cache.ensure(args);
    expect(stale.data).not.toBeNull();
    expect(stale.fetching).toBe(true);
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toBe(2);
  });
  it("a failed refresh keeps what was shown", async () => {
    let fail = false;
    const cache = createWeekCache<string>({ fetcher: async () => (fail ? null : week({ open: [open("o", "2026-11-14T17:00:00Z")] })), keyOf: (a) => a });
    await cache.refresh("k");
    fail = true;
    await cache.refresh("k");
    expect(cache.peek("k")!.open).toHaveLength(1);
  });
  it("the hook keys the cache by person, region and week, and the calendar never asks per day", () => {
    const hook = readFileSync("mobile/hooks/useHomeWeek.ts", "utf8");
    expect(hook).toContain("`${a.userId}|${a.region}|${a.from}|${a.to}`");
    const cal = readFileSync("mobile/components/home/HomeCalendar.tsx", "utf8");
    expect(cal).toContain("useHomeWeek(week.from, week.to)");
    expect(cal).toContain("useHomeWeek(selectedWeek, addDays(selectedWeek, 6))");
    expect(cal.match(/fetchHomeCalendarWeek/g)).toBeNull();
  });
});

describe("6. the route: allow-listed, region aware, nothing hidden", () => {
  const SECRET = "12 Secret Lane, Private Town";
  function world(): FakeDb {
    const run = (id: string, o: Record<string, unknown> = {}) => ({ id, title: id, status: "active", start_at: "2026-11-14T17:00:00Z", run_type: "public", capacity: 10, fee_cents: 1500, service_region: "CT", final_slot_id: null, location_text: "Field A, Town", location_private: SECRET, venue_zip_code: null, created_by: "someone", ...o });
    return makeDb({
      profiles: [{ id: "me", approved: true, is_admin: false, zip_code: null, max_drive_minutes: null }],
      pickup_run_rsvps: [
        { run_id: "joined", user_id: "me", status: "confirmed" },
        { run_id: "wait", user_id: "me", status: "waitlist" },
        { run_id: "gone", user_id: "me", status: "declined" },
        ...Array.from({ length: 10 }, (_, i) => ({ run_id: "full", user_id: `u${i}`, status: "confirmed" })),
        { run_id: "open", user_id: "u1", status: "confirmed" },
      ],
      pickup_run_invites: [{ run_id: "invited", user_id: "me" }],
      pickup_runs: [
        run("joined", { start_at: "2026-11-14T15:00:00Z" }),
        run("wait", { start_at: "2026-11-14T16:00:00Z" }),
        run("hosted", { created_by: "me", start_at: "2026-11-14T14:00:00Z" }),
        run("open", { start_at: "2026-11-14T18:00:00Z" }),
        run("full", { start_at: "2026-11-14T19:00:00Z" }),
        run("canceled", { status: "canceled" }),
        run("completed", { status: "completed" }),
        run("hiddenmatch", { start_at: "2026-11-14T20:00:00Z" }),
        run("selectno", { run_type: "select" }),
        run("invited", { run_type: "select", start_at: "2026-11-14T21:00:00Z" }),
        run("otherregion", { service_region: "NJ" }),
        run("nextmonth", { start_at: "2026-12-20T17:00:00Z" }),
      ],
      tournament_match_runs: [{ run_id: "hiddenmatch", match_id: "m1" }],
      tournaments: [
        { id: "real", title: "Fall Classic", slug: "fall-classic", start_at: "2026-11-14T15:00:00Z", venue: "Park", service_region: "CT", is_active: true, canceled_at: null },
        { id: "testy", title: "Seed Cup", slug: "test-rated", start_at: "2026-11-14T15:00:00Z", venue: "Park", service_region: "CT", is_active: true, canceled_at: null },
        { id: "off", title: "Old Cup", slug: "old-cup", start_at: "2026-11-14T15:00:00Z", venue: "Park", service_region: "CT", is_active: false, canceled_at: null },
        { id: "dead", title: "Canceled Cup", slug: "dead-cup", start_at: "2026-11-14T15:00:00Z", venue: "Park", service_region: "CT", is_active: true, canceled_at: "2026-11-01T00:00:00Z" },
        { id: "later", title: "Winter Cup", slug: "winter", start_at: "2026-12-20T15:00:00Z", venue: "Park", service_region: "CT", is_active: true, canceled_at: null },
      ],
      tournament_matches: [{ tournament_id: "real", stage: "group", is_bye: false, started_at: null, completed_at: null }],
    });
  }
  const call = async (qs = "from=2026-11-08&to=2026-11-14&region=CT", token = "good") => {
    const res = await GET(new Request(`https://site.test/api/home/calendar-week?${qs}`, { headers: token ? { authorization: `Bearer ${token}` } : {} }));
    return { status: res.status, json: (await res.json()) as { mine: Record<string, unknown>[]; open: Record<string, unknown>[]; tournaments: Record<string, unknown>[] } };
  };
  beforeEach(() => {
    h.db = world();
    h.user = "me";
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  it("needs a signed in player", async () => {
    expect((await call("from=2026-11-08&to=2026-11-14&region=CT", "")).status).toBe(401);
    expect((await call("from=2026-11-08&to=2026-11-14&region=CT", "bad")).status).toBe(401);
  });
  it("rejects a bad range or region", async () => {
    expect((await call("from=2026-11-08&to=2026-12-30&region=CT")).status).toBe(400);
    expect((await call("from=x&to=y&region=CT")).status).toBe(400);
    expect((await call("from=2026-11-08&to=2026-11-14")).status).toBe(400);
  });
  it("my games: confirmed, waitlisted and hosted, with my status; declined and canceled left out", async () => {
    const r = await call();
    const byId = Object.fromEntries(r.json.mine.map((m) => [m.id as string, m.my_status]));
    expect(byId).toEqual({ joined: "confirmed", wait: "waitlist", hosted: "hosting" });
  });
  it("open pickups: my region, not mine, not canceled or completed, not other invite-only runs, only this week", async () => {
    const r = await call();
    expect(r.json.open.map((o) => o.id).sort()).toEqual(["full", "invited", "open"]);
  });
  it("a full run is returned with no spots left, so the app shows Full and the waitlist", async () => {
    const full = (await call()).json.open.find((o) => o.id === "full")!;
    expect(full.spots_left).toBe(0);
    expect((await call()).json.open.find((o) => o.id === "open")!.spots_left).toBe(9);
  });
  it("a hidden tournament match record never appears, whatever its status", async () => {
    const r = await call();
    expect([...r.json.mine, ...r.json.open].map((x) => x.id)).not.toContain("hiddenmatch");
  });
  it("tournaments: not test-, not inactive, not canceled, and only this week", async () => {
    expect((await call()).json.tournaments.map((t) => t.id)).toEqual(["real"]);
    expect((await call("from=2026-12-14&to=2026-12-20&region=CT")).json.tournaments.map((t) => t.id)).toEqual(["later"]);
  });
  it("an unapproved account gets pickups but no tournaments", async () => {
    (h.db as FakeDb).tables.profiles![0]!.approved = false;
    expect((await call()).json.tournaments).toEqual([]);
  });
  it("every field is allow-listed: no private location, no player ids, no raw ratings, no payment records", async () => {
    const r = await call();
    expect(Object.keys(r.json.mine[0]!).sort()).toEqual(["capacity", "id", "location_text", "my_status", "start_at", "time_tbd", "title"]);
    expect(Object.keys(r.json.open[0]!).sort()).toEqual(["capacity", "fee_cents", "id", "location_text", "spots_left", "start_at", "status", "time_tbd", "title"]);
    expect(Object.keys(r.json.tournaments[0]!).sort()).toEqual(["final_completed_at", "has_bracket", "id", "live", "service_region", "start_at", "title", "venue"]);
    const text = JSON.stringify(r.json);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("location_private");
    expect(text).not.toMatch(/"user_id"|created_by|slug|payment|score|rating/);
  });
  it("the pickup list is the Games tab's own: the region-runs route still answers as before", async () => {
    const res = await regionRunsGet(new Request("https://site.test/api/pickup/region-runs?region=CT"));
    const j = (await res.json()) as { runs: { id: string }[] };
    expect(res.status).toBe(200);
    expect(j.runs.map((r) => r.id)).toContain("open");
    expect(j.runs.map((r) => r.id)).not.toContain("canceled");
    expect(j.runs.map((r) => r.id)).not.toContain("selectno");
    expect((await regionRunsGet(new Request("https://site.test/api/pickup/region-runs"))).status).toBe(400);
  });
});

describe("7. the screen", () => {
  const day = readFileSync("mobile/components/home/HomeDayView.tsx", "utf8");
  const cal = readFileSync("mobile/components/home/HomeCalendar.tsx", "utf8");
  it("an empty day says something useful and keeps the Get a game button", () => {
    expect(emptyDayTitle(true)).toBe("No pickups yet today");
    expect(emptyDayTitle(false)).toBe("No pickups yet this day");
    expect(day).toContain("Get a game");
    expect(day).not.toContain("Nothing booked");
    expect(groupWeek(week(), NOW).get("2026-11-14") ?? EMPTY_DAY).toEqual(EMPTY_DAY);
  });
  it("Join uses the existing join flow, which owns the rating gate, the waiver and the photo prompt", () => {
    expect(cal).toContain("usePickupJoin");
    expect(cal).toContain("joinPickup(");
    expect(cal).toContain("<PhotoPackageModal");
    expect(readFileSync("mobile/hooks/usePickupJoin.ts", "utf8")).toContain("handleRatingRequired(r.status, j)");
  });
  it("it never shows a price, a private location or an id", () => {
    expect(day).not.toMatch(/fee_cents|feeCents|\$\{.*cents|location_private|user_id/);
  });
  it("theme tokens and the motion config, and Reduce Motion is respected", () => {
    expect(day).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    expect(day).toContain("MOTION.duration.fast");
    expect(day).toContain("staggerDelay");
    expect(day).toContain("useReduceMotion");
    expect(day).toMatch(/reduceMotion \? undefined/);
  });
  it("tournaments link to the bracket, or to the claim screen before there is one", () => {
    expect(cal).toContain("/tournament-bracket-view?tournament_id=");
    expect(cal).toContain('"/field-tournament"');
  });
  it("the Home tournament card and the rating card are still where they were", () => {
    const home = readFileSync("mobile/app/(tabs)/index.tsx", "utf8");
    expect(home).toContain("belowStrip={<HomeTournamentCard />}");
    expect(home).toContain("usePendingRating");
  });
});
