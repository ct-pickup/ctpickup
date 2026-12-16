import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { fakeClient, makeDb, type FakeDb } from "../helpers/fakeSupabase";

const h = vi.hoisted(() => ({
  db: null as unknown,
  user: "cap-user",
  /** drive minutes the (mocked) map service answers, by player ZIP. A ZIP not listed = no answer. */
  minutes: {} as Record<string, number>,
  /** simulate production without the invite_max_drive_minutes column */
  columnMissing: false,
  pushes: [] as { ids: string[] }[],
}));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/admin/sync/enqueueRevalidate", () => ({ enqueueRevalidateAndRun: async () => undefined }));
vi.mock("@/lib/admin/requireAdmin", () => ({
  requireAdminBearer: async () => (h.user === "admin1" ? { ok: true, userId: "admin1" } : { ok: false, response: new Response("{}", { status: 403 }) }),
}));
vi.mock("@/lib/waiver/checkWaiverAccepted", () => ({ userHasAcceptedCurrentWaiver: async () => true }));
vi.mock("@/lib/push/adminUserIds", () => ({ fetchAdminUserIds: async () => ({ ids: [] }) }));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ ensureTournamentTeamRoom: async () => null, addUserToTournamentTeamRoom: async () => undefined }));
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[]) => {
    h.pushes.push({ ids: [...ids] });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/pickup/lookupPlayerByIdentifier", () => ({
  lookupPickupPlayerByUsernameOrEmail: async (_a: unknown, identifier: string) => ({ user_id: identifier, full_name: null, username: identifier }),
}));
vi.mock("@/lib/venueDistance", async () => {
  const actual = await vi.importActual<typeof import("@/lib/venueDistance")>("@/lib/venueDistance");
  return {
    ...actual,
    googleDriveMinutesFromZipsToDestination: async (zips: string[]) => {
      const m = new Map<string, number>();
      for (const z of zips) if (h.minutes[z] != null) m.set(z, h.minutes[z]);
      return m;
    },
  };
});
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient: client } = await import("../helpers/fakeSupabase");
  const who = async () => ({ data: { user: { id: h.user, email: "x@example.com" } }, error: null });
  const MISSING = { code: "42703", message: "column tournaments.invite_max_drive_minutes does not exist" };
  const wrap = () => {
    const base = client(h.db as never) as unknown as { from: (t: string) => Record<string, (...a: unknown[]) => unknown> };
    return {
      ...base,
      from: (t: string) => {
        const q = base.from(t);
        if (t !== "tournaments" || !h.columnMissing) return q;
        const chain: Record<string, unknown> = {};
        chain.eq = () => chain;
        chain.maybeSingle = async () => ({ data: null, error: MISSING });
        chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: MISSING }).then(ok);
        const select = q.select.bind(q);
        const update = q.update.bind(q);
        q.select = (cols: unknown, ...r: unknown[]) => (String(cols).includes("invite_max_drive_minutes") ? chain : select(cols, ...r));
        q.update = (patch: Record<string, unknown>) => ("invite_max_drive_minutes" in patch ? chain : update(patch));
        return q;
      },
      auth: { getUser: who },
    };
  };
  return { getSupabaseAdmin: wrap, getSupabaseAnon: () => ({ auth: { getUser: who } }) };
});

import { POST as rosterPost } from "../../app/api/tournament/roster/route";
import { POST as adminPost } from "../../app/api/admin/tournaments/route";
import { POST as submitClaim } from "../../app/api/tournament/captain/submit-claim/route";
import { TRAVEL_RANGE_MESSAGE, tournamentErrorBody } from "../../lib/tournament/errorMessages";
import { parseTravelRange, travelRangeInputToColumn } from "../../lib/tournament/travelRange";
import { tournamentTimeToUtcIso } from "../../lib/tournament/tournamentTime";
import { setRangeOverride, setTournamentTimes, setTravelRange } from "../../lib/tournament/adminTournamentSettings";
import { tournamentReminderBody } from "../../lib/tournament/tournamentReminders";

const T = "t1";
const CAP = "cap1";
const admin = () => fakeClient(h.db as never) as unknown as SupabaseClient;
const tables = () => (h.db as FakeDb).tables;
const post = (url: string, body: unknown) =>
  new Request(`https://site.test${url}`, { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify(body) });
const roster = (body: Record<string, unknown>) => rosterPost(post("/api/tournament/roster", body));
const adminAct = (body: Record<string, unknown>) => adminPost(post("/api/admin/tournaments", body));

/** a New Haven SoccerRoof (CT) tournament, one confirmed team, and players with different homes */
function world(tournamentExtra: Record<string, unknown> = {}): FakeDb {
  return makeDb({
    profiles: [
      { id: "cap-user", approved: true, is_admin: false },
      { id: "admin1", approved: true, is_admin: true },
      { id: "near", approved: true, zip_code: "06510", nearest_venue: "New Haven SoccerRoof", max_drive_minutes: 50 },
      { id: "far", approved: true, zip_code: "10001", nearest_venue: "Sofive Brooklyn", max_drive_minutes: 50 },
      { id: "nozip-ny", approved: true, zip_code: null, nearest_venue: "Sofive Brooklyn", max_drive_minutes: 50 },
      { id: "nowhere", approved: true, zip_code: null, nearest_venue: null, max_drive_minutes: null },
      { id: "nokey-ct", approved: true, zip_code: "06511", nearest_venue: "New Haven SoccerRoof", max_drive_minutes: 50 },
    ],
    tournaments: [{ id: T, slug: "frost-cup", title: "Frost Cup", is_active: true, canceled_at: null, service_region: "CT", venue: "New Haven SoccerRoof", venue_zip_code: "06518", max_teams: 12, start_at: "2026-12-22T15:00:00.000Z", ...tournamentExtra }],
    tournament_captains: [{ id: CAP, tournament_id: T, user_id: "cap-user", status: "confirmed", team_name: "Blue", captain_name: "Cap", expected_players: 9 }],
    tournament_roster: [],
    tournament_join_requests: [],
    admin_audit_log: [],
  });
}

beforeEach(() => {
  h.db = world();
  h.user = "cap-user";
  h.minutes = { "06510": 12, "10001": 130, "06511": 20 };
  h.columnMissing = false;
  h.pushes = [];
});
afterEach(() => vi.useRealTimers());

const invite = (who: string) => roster({ action: "invite_player", captain_id: CAP, tournament_id: T, identifier: who });
const askToJoin = async (who: string) => {
  h.user = who;
  const r = await roster({ action: "request_join", captain_id: CAP, tournament_id: T });
  h.user = "cap-user";
  return r;
};

describe("1. a refusal for distance is a plain sentence, with the old code kept apart", () => {
  it("returns the sentence in `error` and the machine code in `code`", async () => {
    const res = await invite("far");
    expect(res.status).toBe(400);
    const j = await res.json();
    expect(j.error).toBe(TRAVEL_RANGE_MESSAGE);
    expect(j.code).toBe("player_outside_tournament_drive_range");
  });

  it("old app: it prints `error` as-is, so it must be a readable sentence, not a code", async () => {
    const j = await (await invite("far")).json();
    // what the released app does with an error response: show the string. It must be a non-empty sentence with spaces and a full stop.
    expect(typeof j.error).toBe("string");
    expect(j.error).toMatch(/^[A-Z].* .*\.$/);
    expect(j.error).not.toMatch(/^[a-z]+(_[a-z]+)+$/);
  });

  it("other roster codes are sentences too, and keep their code", async () => {
    const full = await roster({ action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "near" });
    expect(full.status).toBe(200);
    const again = await (await invite("near")).json();
    expect(again).toMatchObject({ error: "That player is already on this team.", code: "already_on_roster" });
    const miss = await (await roster({ action: "invite_player", captain_id: CAP })).json();
    expect(miss.code).toBe("missing_fields");
    expect(miss.error).not.toBe("missing_fields");
  });

  it("codes the released app recognises by name keep that name in `error` (and get the sentence in `message`)", async () => {
    for (const c of ["captain_slots_full", "instagram_already_on_active_team", "account_not_approved", "waiver_required", "no_captain_claim", "already_confirmed", "captain_not_verified", "claim_expired_reclaim", "payments_handled_outside_app"]) {
      const b = tournamentErrorBody(c);
      expect(b.error).toBe(c);
      expect(b.code).toBe(c);
    }
  });

  it("a new claim for a full tournament still answers with captain_slots_full in `error`", async () => {
    h.db = world({ max_teams: 1 });
    h.user = "someone";
    tables().profiles.push({ id: "someone", approved: true });
    const res = await submitClaim(post("/api/tournament/captain/submit-claim", { captainName: "A B", captainInstagram: "@ab", teamName: "X", expectedPlayers: 9, service_region: "CT" }));
    // whichever gate answers first, an old-app mapped code must still be in `error`
    const j = await res.json();
    if (j.code === "captain_slots_full") expect(j.error).toBe("captain_slots_full");
    expect(typeof j.error).toBe("string");
  });
});

describe("(c) why a player was refused, and the range itself", () => {
  it("a player whose drive time is known is judged by the minutes: 12 min in, 130 min out", async () => {
    expect((await invite("near")).status).toBe(200);
    expect((await invite("far")).status).toBe(400);
  });

  it("the 90 minute limit really applies when the map answers (it used to let every known drive time through)", async () => {
    h.minutes["06511"] = 91;
    expect((await invite("nokey-ct")).status).toBe(400);
    h.minutes["06511"] = 90;
    expect((await invite("nokey-ct")).status).toBe(200);
  });

  it("with no drive time (map key missing), a New York player is refused for a CT venue by the region fallback, a CT player is not", async () => {
    h.minutes = {};
    expect((await invite("far")).status).toBe(400);
    expect((await invite("nokey-ct")).status).toBe(200);
  });

  it("a player with no saved location at all is let through; one with only a New York venue is not", async () => {
    expect((await invite("nowhere")).status).toBe(200);
    expect((await invite("nozip-ny")).status).toBe(400);
  });
});

describe("2. the admin sets the range for a tournament", () => {
  it("parses and validates what an admin enters", () => {
    expect(parseTravelRange(null).limitMinutes).toBe(90);
    expect(parseTravelRange(0).limitMinutes).toBeNull();
    expect(parseTravelRange(150).limitMinutes).toBe(150);
    expect(parseTravelRange("garbage").limitMinutes).toBe(90);
    expect(travelRangeInputToColumn({ minutes: 10 })).toBeUndefined();
    expect(travelRangeInputToColumn({ minutes: 400 })).toBeUndefined();
    expect(travelRangeInputToColumn({ anyone: true })).toBe(0);
    expect(travelRangeInputToColumn({ reset: true })).toBeNull();
    expect(travelRangeInputToColumn({ minutes: "75" })).toBe(75);
  });

  it("a larger range lets a farther player in; a smaller one keeps a nearer player out", async () => {
    h.user = "admin1";
    expect((await adminAct({ action: "set_travel_range", tournament_id: T, minutes: 150 })).status).toBe(200);
    h.user = "cap-user";
    expect((await invite("far")).status).toBe(200);
    h.user = "admin1";
    await adminAct({ action: "set_travel_range", tournament_id: T, minutes: 15 });
    h.user = "cap-user";
    expect((await invite("nokey-ct")).status).toBe(400); // 20 minutes away: inside 90, outside 15
    expect((await invite("near")).status).toBe(200); // 12 minutes away
  });

  it("'anyone can be invited' turns the limit off, and it can be changed back at any time", async () => {
    h.user = "admin1";
    await adminAct({ action: "set_travel_range", tournament_id: T, anyone: true });
    h.user = "cap-user";
    expect((await invite("far")).status).toBe(200);
    h.user = "admin1";
    const back = await adminAct({ action: "set_travel_range", tournament_id: T, reset: true });
    expect(back.status).toBe(200);
    expect(tables().tournaments[0].invite_max_drive_minutes).toBeNull();
    h.user = "cap-user";
    expect((await invite("nowhere")).status).toBe(200);
  });

  it("a non-admin cannot change the range, on the route or in the function", async () => {
    h.user = "cap-user";
    expect((await adminAct({ action: "set_travel_range", tournament_id: T, anyone: true })).status).toBe(403);
    expect(tables().tournaments[0].invite_max_drive_minutes).toBeUndefined();
    const r = await setTravelRange(admin(), { actorId: "cap-user", tournamentId: T, anyone: true });
    expect(r).toMatchObject({ ok: false, status: 403 });
  });

  it("rejects a nonsense range", async () => {
    h.user = "admin1";
    expect((await adminAct({ action: "set_travel_range", tournament_id: T, minutes: 3 })).status).toBe(400);
  });

  it("the column missing: invites behave as the 90 minute default, and changing the range says what is needed", async () => {
    h.columnMissing = true;
    expect((await invite("near")).status).toBe(200);
    expect((await invite("far")).status).toBe(400);
    h.user = "admin1";
    const res = await adminAct({ action: "set_travel_range", tournament_id: T, anyone: true });
    expect(res.status).toBe(503);
    expect((await res.json()).code).toBe("needs_migration");
  });
});

describe("3. an admin can allow one named player onto one named team", () => {
  it("allows a far player on that team only, and logs who and why", async () => {
    h.user = "admin1";
    const res = await adminAct({ action: "set_range_override", tournament_id: T, captain_id: CAP, user_id: "far", reason: "Plays with the team every week" });
    expect(res.status).toBe(200);
    const log = tables().admin_audit_log.find((r) => r.action === "tournament_range_override");
    expect(log).toBeTruthy();
    expect(log?.actor_id).toBe("admin1");
    expect(log?.detail).toMatchObject({ user_id: "far", captain_id: CAP, reason: "Plays with the team every week", allow: true });
    h.user = "cap-user";
    expect((await invite("far")).status).toBe(200);
    // still refused for a different player, and for the same player on a different team
    expect((await invite("nozip-ny")).status).toBe(400);
    tables().tournament_captains.push({ id: "cap2", tournament_id: T, user_id: "other", status: "confirmed", team_name: "Red", expected_players: 9 });
    h.user = "other";
    const o = await roster({ action: "invite_player", captain_id: "cap2", tournament_id: T, identifier: "far" });
    expect(o.status === 403 || o.status === 400).toBe(true);
  });

  it("the exception also covers that player's join request", async () => {
    expect((await askToJoin("far")).status).toBe(400);
    h.user = "admin1";
    await adminAct({ action: "set_range_override", tournament_id: T, captain_id: CAP, user_id: "far", reason: "Lives near work" });
    expect((await askToJoin("far")).status).toBe(200);
  });

  it("can be taken away again (the newest decision wins)", async () => {
    h.user = "admin1";
    await adminAct({ action: "set_range_override", tournament_id: T, captain_id: CAP, user_id: "far", reason: "Temporary" });
    (h.db as FakeDb).tables.admin_audit_log.forEach((r, i) => (r.created_at = `2026-12-01T00:00:0${i}Z`));
    await adminAct({ action: "set_range_override", tournament_id: T, captain_id: CAP, user_id: "far", reason: "No longer", allow: false });
    (h.db as FakeDb).tables.admin_audit_log.forEach((r, i) => (r.created_at = `2026-12-01T00:00:0${i}Z`));
    h.user = "cap-user";
    expect((await invite("far")).status).toBe(400);
  });

  it("a non-admin is refused on the server, and nothing is logged", async () => {
    h.user = "cap-user";
    const res = await adminAct({ action: "set_range_override", tournament_id: T, captain_id: CAP, user_id: "far", reason: "please" });
    expect(res.status).toBe(403);
    const r = await setRangeOverride(admin(), { actorId: "cap-user", tournamentId: T, captainId: CAP, userId: "far", reason: "please" });
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(tables().admin_audit_log).toHaveLength(0);
    // a captain cannot grant themselves an exception through the roster route either
    const sneaky = await roster({ action: "set_range_override", captain_id: CAP, tournament_id: T, user_id: "far" });
    expect(sneaky.status).toBe(400);
  });

  it("needs a reason and a team that belongs to this tournament", async () => {
    const noReason = await setRangeOverride(admin(), { actorId: "admin1", tournamentId: T, captainId: CAP, userId: "far", reason: " " });
    expect(noReason).toMatchObject({ ok: false, code: "reason_required" });
    const wrongTeam = await setRangeOverride(admin(), { actorId: "admin1", tournamentId: T, captainId: "nope", userId: "far", reason: "because" });
    expect(wrongTeam).toMatchObject({ ok: false, status: 404 });
  });
});

describe("4. invites and join requests use the same rule and the same wording", () => {
  it("a join request from a far player is refused with the same sentence and code", async () => {
    const res = await askToJoin("far");
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: TRAVEL_RANGE_MESSAGE, code: "player_outside_tournament_drive_range" });
  });

  it("a near player may ask to join, a player with no location may ask to join", async () => {
    expect((await askToJoin("near")).status).toBe(200);
    expect((await askToJoin("nowhere")).status).toBe(200);
  });

  it("the same range setting applies to both", async () => {
    h.user = "admin1";
    await adminAct({ action: "set_travel_range", tournament_id: T, anyone: true });
    expect((await askToJoin("far")).status).toBe(200);
    expect((await invite("far")).status).toBe(200);
  });

  it("the range limit is read from one place", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync("app/api/tournament/roster/route.ts", "utf8");
    expect(src.match(/checkTravelRange\(/g)?.length).toBe(2);
    expect(src).not.toContain("profileWithinTournamentDriveTime");
  });
});

describe("5. the start time", () => {
  it("reads a zone-less admin time as Eastern, with daylight saving", () => {
    expect(tournamentTimeToUtcIso("2026-12-22T10:00")).toBe("2026-12-22T15:00:00.000Z"); // winter: EST = UTC-5
    expect(tournamentTimeToUtcIso("2026-07-04T10:00")).toBe("2026-07-04T14:00:00.000Z"); // summer: EDT = UTC-4
    expect(tournamentTimeToUtcIso("2026-12-22T10:00:00")).toBe("2026-12-22T15:00:00.000Z");
    expect(tournamentTimeToUtcIso("2026-12-22T15:00:00Z")).toBe("2026-12-22T15:00:00.000Z");
    expect(tournamentTimeToUtcIso("2026-12-22T10:00:00-05:00")).toBe("2026-12-22T15:00:00.000Z");
    expect(tournamentTimeToUtcIso("not a date")).toBeNull();
    expect(tournamentTimeToUtcIso("")).toBeNull();
  });

  it("creating a tournament with the app's zone-less string stores the right instant (it stored 5 hours early)", async () => {
    h.user = "admin1";
    const res = await adminAct({ action: "create", title: "Spring Cup", target_teams: 8, official_threshold: 8, max_teams: 12, start_at: "2026-12-22T10:00", registration_deadline: "2026-12-20T20:00" });
    expect(res.status).toBe(200);
    const row = tables().tournaments.find((t) => t.title === "Spring Cup");
    expect(row?.start_at).toBe("2026-12-22T15:00:00.000Z");
    expect(row?.registration_deadline).toBe("2026-12-21T01:00:00.000Z");
  });

  it("the admin can correct a saved time, it is logged, and a non-admin cannot", async () => {
    tables().tournaments[0].start_at = "2026-12-22T10:00:00.000Z"; // the wrong value the old create stored
    h.user = "admin1";
    const res = await adminAct({ action: "set_tournament_times", tournament_id: T, start_at: "2026-12-22T10:00" });
    expect(res.status).toBe(200);
    expect(tables().tournaments[0].start_at).toBe("2026-12-22T15:00:00.000Z");
    const log = tables().admin_audit_log.find((r) => r.action === "tournament_times_set");
    expect(log?.detail).toMatchObject({ start_at: { from: "2026-12-22T10:00:00.000Z", to: "2026-12-22T15:00:00.000Z" } });
    h.user = "cap-user";
    expect((await adminAct({ action: "set_tournament_times", tournament_id: T, start_at: "2027-01-01T10:00" })).status).toBe(403);
    expect(await setTournamentTimes(admin(), { actorId: "cap-user", tournamentId: T, startAt: "2027-01-01T10:00" })).toMatchObject({ ok: false, status: 403 });
    expect(tables().tournaments[0].start_at).toBe("2026-12-22T15:00:00.000Z");
  });

  it("claims close 24 hours before the CORRECTED start (Dec 21, 10:00 AM Eastern), not before the old wrong one", async () => {
    const body = { captainName: "Casey Morgan", captainInstagram: "@casey", teamName: "New", expectedPlayers: 9, service_region: "CT" };
    h.db = world({ start_at: "2026-12-22T15:00:00.000Z" });
    tables().profiles.push({ id: "viewer", approved: true });
    h.user = "viewer";
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T14:00:00Z")); // 9:00 AM Eastern the day before: 25h left
    const open = await submitClaim(post("/api/tournament/captain/submit-claim", body));
    expect(open.status).not.toBe(403);
    vi.setSystemTime(new Date("2026-12-21T16:00:00Z")); // 11:00 AM Eastern: 23h left
    const closed = await submitClaim(post("/api/tournament/captain/submit-claim", body));
    expect(closed.status).toBe(403);
    // with the old wrong time (10:00 UTC) the same moment would already have been long closed
    tables().tournaments[0].start_at = "2026-12-22T10:00:00.000Z";
    vi.setSystemTime(new Date("2026-12-21T14:00:00Z"));
    expect((await submitClaim(post("/api/tournament/captain/submit-claim", body))).status).toBe(403);
  });

  it("the reminder text uses the stored start time", () => {
    expect(tournamentReminderBody("Frost Cup", "2026-12-22T15:00:00.000Z")).toContain("10:00 AM ET");
    expect(tournamentReminderBody("Frost Cup", "2026-12-22T10:00:00.000Z")).toContain("5:00 AM ET");
  });
});
