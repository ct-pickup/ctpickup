/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";

const h = vi.hoisted(() => ({ db: null as unknown, user: "admin1" }));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  const { exactForScore } = await import("../../lib/ratings/starScale");
  const make = () => {
    const db = h.db as FakeDb;
    const c = fakeClient(db as never);
    return {
      ...c,
      // player_cards is a view over player_ratings in the real database: keep the stand-in in step with it
      from: (t: string) => {
        if (t === "player_cards") {
          db.tables.player_cards = (db.tables.player_ratings ?? []).map((r) => ({
            user_id: r.user_id,
            rating_exact: exactForScore(Number(r.score), Number(r.star_rating)),
            rated_games: ((db.tables.rating_events ?? []) as { user_id: string }[]).filter((e) => e.user_id === r.user_id).length,
          }));
        }
        return c.from(t);
      },
      auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) },
    };
  };
  return { getSupabaseAdmin: make };
});
// the admin check itself (requireAdminBearer) reads the same fake database: token -> user, then profiles.is_admin
vi.mock("@/lib/supabase/service", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return {
    supabaseService: () => ({ ...fakeClient(h.db as never), auth: { getUser: async (t: string) => (t ? { data: { user: { id: h.user } }, error: null } : { data: { user: null }, error: { message: "no" } }) } }),
    trySupabaseService: () => null,
  };
});

import { GET, POST } from "../../app/api/admin/ratings/route";
import { loadExactRatings } from "../../lib/ratings/exactRatings";
import { seedTeams } from "../../lib/tournament/seeding";

const T = "t1";
const SECRET = { score: "SCORE-SECRET", instagram: "ig_secret_handle", pay: "pay-secret" };

function seeded(): FakeDb {
  const db = makeDb({
    profiles: [
      { id: "admin1", is_admin: true },
      { id: "p1", first_name: "Sam", last_name: "Rivera", instagram: SECRET.instagram, is_admin: false },
      { id: "p2", first_name: "Ana", last_name: "Long", is_admin: false },
      { id: "p3", first_name: "Lee", last_name: "Kim", is_admin: false },
      { id: "p4", first_name: "Max", last_name: "Poe", is_admin: false },
      { id: "p5", first_name: "Zed", last_name: "Out", is_admin: false },
    ],
    tournaments: [
      { id: "t-test", slug: "test-demo", title: "Test Cup", is_active: false, created_at: "2026-12-10T00:00:00Z" },
      { id: T, slug: "frost-cup", title: "Frost Cup", is_active: true, created_at: "2026-12-01T00:00:00Z" },
      { id: "t-old", slug: "autumn", title: "Autumn", is_active: false, created_at: "2026-10-01T00:00:00Z" },
    ],
    tournament_captains: [
      { id: "c1", tournament_id: T, team_name: "Alphas", user_id: "p1", status: "payment_received", payment_instructions: SECRET.pay },
      { id: "c2", tournament_id: T, team_name: "Bravos", user_id: "p3", status: "payment_pending" },
      { id: "c3", tournament_id: T, team_name: "Rejected FC", user_id: "p5", status: "claim_rejected" },
    ],
    tournament_roster: [
      { captain_id: "c1", user_id: "p2", status: "accepted" },
      { captain_id: "c2", user_id: "p4", status: "invited" },
    ],
    player_ratings: [{ user_id: "p1", score: 81, star_rating: 3.5, verification: "document", reliability: 92 }],
    rating_events: [{ user_id: "p1", session_id: "s1" }],
    admin_audit_log: [],
    star_bands: [],
    pickup_runs: [],
    pickup_run_results: [],
    tournament_matches: [],
    points_events: [],
  });
  return db;
}
const tables = () => (h.db as FakeDb).tables;
const call = (method: "GET" | "POST", path: string, body?: unknown, auth = "Bearer t") =>
  (method === "GET" ? GET : POST)(new Request(`https://x.test/api/admin/ratings${path}`, { method, headers: { authorization: auth }, body: body ? JSON.stringify(body) : undefined })).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, any> }));
const set = (user_id: string, rating: unknown) => call("POST", "", { user_id, rating, tournament_id: T });
const audit = () => tables().admin_audit_log!.filter((r) => r.action === "admin_set_rating");

beforeEach(() => {
  h.db = seeded();
  h.user = "admin1";
  for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
});

describe("only an admin can use it", () => {
  it("a signed-in non-admin is refused on both the read and the write, and nothing changes", async () => {
    h.user = "p1";
    expect((await call("GET", "")).status).toBe(403);
    expect((await call("GET", `?tournament_id=${T}`)).status).toBe(403);
    const search = await call("GET", "?scope=all&q=sam");
    expect(search.status).toBe(403);
    expect(JSON.stringify(search.json)).not.toMatch(/Sam|Rivera|players/);
    const r = await set("p2", 4);
    expect(r.status).toBe(403);
    expect(tables().player_ratings).toHaveLength(1);
    expect(audit()).toEqual([]);
  });
  it("no token is refused", async () => {
    const res = await POST(new Request("https://x.test/api/admin/ratings", { method: "POST", body: JSON.stringify({ user_id: "p2", rating: 4 }) }));
    expect(res.status).toBe(401);
  });
});

describe("rating one player", () => {
  it("a player with no rating row gets one (like the approval flow) and shows exactly what was typed", async () => {
    const r = await set("p2", "3.5");
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ ok: true, changed: true, previous: null, rating: 3.5 });
    const row = tables().player_ratings!.find((x) => x.user_id === "p2")!;
    expect(Object.keys(row)).toEqual(expect.arrayContaining(["score", "updated_at", "user_id"]));
    expect(row.score).toBe(81);
  });

  it("setting twice works: the second shows the first as 'before', and each change is one audit line with who, player, old and new", async () => {
    await set("p2", 3.5);
    const r = await set("p2", 2.3);
    expect(r.json).toMatchObject({ previous: 3.5, rating: 2.3, changed: true });
    expect(audit()).toHaveLength(2);
    expect(audit()[1]).toMatchObject({ actor_id: "admin1", action: "admin_set_rating", detail: { user_id: "p2", old_rating: 3.5, new_rating: 2.3, tournament_id: T } });
    expect(JSON.stringify(audit())).not.toMatch(/"score"/);
  });

  it("the same value again changes nothing and writes no audit line", async () => {
    await set("p2", 3.5);
    const again = await set("p2", 3.5);
    expect(again.json).toMatchObject({ ok: true, changed: false, rating: 3.5 });
    expect(audit()).toHaveLength(1);
  });

  it("a player whose stored half star lags behind (the slow-moving rule) is moved to the typed star", async () => {
    // p1 is a 3.5 (score 81). Asking for 2.0 would normally need the score to fall a full point past the edge first.
    const r = await set("p1", 2);
    expect(r.json).toMatchObject({ previous: 3.5, rating: 2 });
    expect(tables().player_ratings!.find((x) => x.user_id === "p1")!.star_rating).toBe(2);
  });

  it("no per-game or per-day cap is involved: a jump from 3.5 to 0.5 and back is saved in full", async () => {
    expect((await set("p1", 0.5)).json.rating).toBe(0.5);
    expect((await set("p1", 5)).json.rating).toBe(5);
    expect(((h.db as FakeDb).rpcCalls).map((c) => c.name)).toEqual([]);
  });

  it("it creates no match, no rated game, no rating event, no points and no result", async () => {
    const snap = () => JSON.stringify([tables().rating_events, tables().pickup_runs, tables().pickup_run_results, tables().tournament_matches, tables().points_events]);
    const before = snap();
    await set("p2", 4);
    await set("p1", 1);
    expect(snap()).toBe(before);
  });

  it("an unverified player rated above the normal limit is told what the app may do next", async () => {
    tables().player_ratings!.push({ user_id: "p3", score: 50, star_rating: 2, verification: "self", reliability: 90 });
    const r = await set("p3", 4);
    expect(r.json.note).toMatch(/not verified enough for 4\.00 stars.*move them down to 3\.00 stars/);
    expect((await set("p1", 3)).json.note).toBeNull();
  });
});

describe("what is refused, in plain words", () => {
  it.each([["", "Type a rating"], ["abc", "Use a number"], ["0.4", "between 0.5 and 5"], ["5.5", "between 0.5 and 5"], ["3.456", "at most two decimals"]])("%j", async (v, part) => {
    const r = await set("p2", v);
    expect(r.status).toBe(400);
    expect(r.json.error).toContain(part);
    expect(JSON.stringify(r.json)).not.toMatch(/code|violates|PGRST|null value/i);
    expect(tables().player_ratings).toHaveLength(1);
  });
  it("an unknown player is a 404 with a sentence", async () => {
    const r = await set("nobody", 3);
    expect(r.status).toBe(404);
    expect(r.json.error).toBe("That player was not found.");
  });
  it("if the history line cannot be written, it says so loudly", async () => {
    (h.db as FakeDb).failTables.admin_audit_log = "relation does not exist";
    const r = await set("p2", 3);
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/history line could not be written/);
  });
});

describe("the list and the team averages", () => {
  it("defaults to the newest tournament that is not a test one, and lists the test one too", async () => {
    const r = await call("GET", "");
    expect(r.json.default_id).toBe(T);
    expect(r.json.tournaments.map((t: { id: string }) => t.id)).toEqual(["t-test", T, "t-old"]);
  });

  it("lists captains and accepted players of approved or paid teams only, unrated first, with full names (admin only)", async () => {
    const r = await call("GET", `?tournament_id=${T}`);
    expect(r.status).toBe(200);
    const names = r.json.players.map((p: { name: string; team_name: string; rated: boolean }) => `${p.name}|${p.team_name}|${p.rated ? "rated" : "unrated"}`);
    expect(names).toEqual(["Ana Long|Alphas|unrated", "Lee Kim|Bravos|unrated", "Sam Rivera|Alphas|rated"]);
    expect(r.json).toMatchObject({ rated_count: 1, total: 3 });
  });

  it("the rated count and the team average follow a manual rating", async () => {
    await set("p2", 3);
    const r = await call("GET", `?tournament_id=${T}`);
    expect(r.json.rated_count).toBe(2);
    const alphas = r.json.teams.find((t: { team_name: string }) => t.team_name === "Alphas");
    expect(alphas).toMatchObject({ players: 2, rated_players: 2 });
    expect(alphas.average).toBeCloseTo((3.5 + 3) / 2, 1);
  });

  it("a manually rated player counts in the draw even with no rated game, a never-rated one still does not", async () => {
    await set("p2", 3);
    const ratings = await loadExactRatings((await import("../../lib/server/runtimeClients")).getSupabaseAdmin() as never, ["p1", "p2", "p3"], { includeManual: true });
    expect(ratings.get("p2")).toMatchObject({ manual: true, ratedGames: 0 });
    const plain = await loadExactRatings((await import("../../lib/server/runtimeClients")).getSupabaseAdmin() as never, ["p2"]);
    expect(plain.get("p2")!.manual).toBeUndefined();
    const seeded2 = seedTeams([{ id: "a", team_name: "A", user_ids: ["p2"] }, { id: "b", team_name: "B", user_ids: ["p3"] }], ratings);
    expect(seeded2.find((s) => s.id === "a")!.team_avg).toBe(3);
    const without = seedTeams([{ id: "a", team_name: "A", user_ids: ["p2"] }], await loadExactRatings((await import("../../lib/server/runtimeClients")).getSupabaseAdmin() as never, ["p2"]));
    expect(without[0]!.team_avg).toBeNull();
  });

  it("nothing a player must not see is in any response: no raw score, handle, payment or other keys", async () => {
    await set("p2", 3);
    const all = JSON.stringify([(await call("GET", "")).json, (await call("GET", `?tournament_id=${T}`)).json, (await set("p1", 2)).json]);
    expect(all).not.toContain(SECRET.instagram);
    expect(all).not.toContain(SECRET.pay);
    expect(all).not.toMatch(/"score"|reliability(?!_raised)|verification|star_rating|instagram|payment/i);
  });
});
