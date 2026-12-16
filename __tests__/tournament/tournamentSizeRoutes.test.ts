import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, makeDb, type FakeDb } from "../helpers/fakeSupabase";

type Push = { ids: string[]; msg: { title: string; body: string; data?: Record<string, unknown> } };
const h = vi.hoisted(() => ({
  db: null as unknown,
  user: "admin1",
  pushes: [] as Push[],
  /** table -> columns that "do not exist" in the database (a migration that is not applied yet) */
  missing: {} as Record<string, string[]>,
  stripeCreate: 0,
}));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/admin/sync/enqueueRevalidate", () => ({ enqueueRevalidateAndRun: async () => undefined }));
vi.mock("@/lib/admin/surfaceHealth", () => ({ recordTournamentActivationChange: async () => undefined }));
vi.mock("@/lib/admin/requireAdmin", () => ({
  requireAdminBearer: async () => (h.user === "admin1" ? { ok: true, userId: "admin1" } : { ok: false, response: new Response("{}", { status: 403 }) }),
}));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ ensureTournamentTeamRoom: async () => null, addUserToTournamentTeamRoom: async () => undefined }));
vi.mock("@/lib/waiver/checkWaiverAccepted", () => ({ userHasAcceptedCurrentWaiver: async () => true }));
vi.mock("@/lib/payments/recordCheckoutStarted", () => ({ recordPlatformCheckoutStarted: async () => undefined }));
vi.mock("@/lib/push/adminUserIds", () => ({ fetchAdminUserIds: async () => ({ ids: ["admin1"] }) }));
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[], msg: Push["msg"]) => {
    h.pushes.push({ ids: [...ids], msg });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient: client } = await import("../helpers/fakeSupabase");
  const who = async () => ({ data: { user: { id: h.user, email: "x@example.com" } }, error: null });
  const gone = (col: string, table: string) => ({ code: "42703", message: `column ${table}.${col} does not exist` });
  const wrap = () => {
    const base = client(h.db as never) as unknown as { from: (t: string) => Record<string, (...a: unknown[]) => unknown> };
    return {
      ...base,
      from: (t: string) => {
        const q = base.from(t);
        const cols = h.missing[t];
        if (!cols?.length) return q;
        const chainWith = (err: unknown) => {
          const chain: Record<string, unknown> = {};
          for (const k of ["eq", "in", "is", "order", "limit", "select", "neq"]) chain[k] = () => chain;
          chain.maybeSingle = async () => ({ data: null, error: err });
          chain.single = async () => ({ data: null, error: err });
          chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: err }).then(ok);
          return chain;
        };
        const select = q.select.bind(q);
        const update = q.update.bind(q);
        const insert = q.insert.bind(q);
        q.select = (c: unknown, ...r: unknown[]) => {
          const hit = cols.find((x) => String(c).includes(x));
          return hit ? chainWith(gone(hit, t)) : select(c, ...r);
        };
        q.update = (p: Record<string, unknown>) => {
          const hit = cols.find((x) => x in p);
          return hit ? chainWith(gone(hit, t)) : update(p);
        };
        q.insert = (p: Record<string, unknown> | Record<string, unknown>[]) => {
          const rows = Array.isArray(p) ? p : [p];
          const hit = cols.find((x) => rows.some((r) => x in r));
          return hit ? chainWith(gone(hit, t)) : insert(p);
        };
        return q;
      },
      auth: { getUser: who },
    };
  };
  return {
    getSupabaseAdmin: wrap,
    getSupabaseAnon: () => ({ auth: { getUser: who } }),
    getStripeTournament: () => ({
      checkout: { sessions: { create: async () => { h.stripeCreate += 1; return { id: "cs_x", url: "https://stripe.test/pay", payment_intent: null }; }, retrieve: async () => ({ id: "cs", status: "expired" }) } },
    }),
  };
});

import { POST as bracketPost } from "../../app/api/admin/tournaments/bracket/route";
import { POST as adminPost } from "../../app/api/admin/tournaments/route";
import { GET as publicGet } from "../../app/api/tournament/public/route";
import { POST as checkout } from "../../app/api/stripe/create-checkout-session/route";
import { markCaptainPaid } from "../../lib/tournament/manualPayment";
import { flagOverCapacity, loadCapacity } from "../../lib/tournament/capacity";
import { loadTournamentFormat } from "../../lib/tournament/formatSettings";
import { setTournamentFormat, previewTournamentFormat } from "../../lib/tournament/adminTournamentSettings";
import { recalculateOutdoorGroupStandings } from "../../lib/tournament/recalculateOutdoorGroupStandings";

const T = "t1";
const tables = () => (h.db as FakeDb).tables;
const admin = () => fakeClient(h.db as never) as unknown as SupabaseClient;
const req = (url: string, init: RequestInit = {}) => new Request(`https://site.test${url}`, { ...init, headers: { authorization: "Bearer t", ...(init.headers ?? {}) } });
const post = (url: string, body: unknown) => req(url, { method: "POST", body: JSON.stringify(body) });

function world(teams: number, tournament: Record<string, unknown> = {}): FakeDb {
  const caps = Array.from({ length: teams }, (_, i) => ({ id: `c${i + 1}`, tournament_id: T, status: "payment_received", team_name: `Team ${i + 1}`, captain_name: `Cap ${i + 1}`, user_id: `u${i + 1}`, captain_verified: true, payment_method: "stripe" }));
  const db = makeDb({
    profiles: [{ id: "admin1", is_admin: true }],
    tournaments: [{ id: T, slug: "frost-cup", title: "Frost Cup", is_active: true, canceled_at: null, min_roster_players: 1, rated: false, count_for_season: false, max_teams: 12, official_threshold: 8, target_teams: 8, payment_mode: "stripe", ...tournament }],
    tournament_captains: caps,
    tournament_roster: [],
    tournament_groups: [],
    tournament_group_members: [],
    tournament_matches: [],
    tournament_match_goals: [],
    tournament_payments: [],
    admin_audit_log: [],
    user_push_devices: [],
    player_cards: caps.map((c, i) => ({ user_id: c.user_id, rating_exact: 4.6 - i * 0.1, rated_games: 10 })),
  });
  db.mintIds = ["tournament_groups", "tournament_matches", "tournament_group_members"];
  return db;
}
const generate = async (extra: Record<string, unknown> = {}) => {
  h.user = "admin1";
  const res = await bracketPost(post("/api/admin/tournaments/bracket", { tournament_id: T, action: "generate", confirm_wipe: true, ...extra }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const groupMatches = () => tables().tournament_matches!.filter((m) => m.stage === "group");

beforeEach(() => {
  h.db = world(8);
  h.user = "admin1";
  h.pushes = [];
  h.missing = {};
  h.stripeCreate = 0;
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("Generate Groups for 8 to 16 teams", () => {
  const expected: Record<number, { sizes: number[]; matches: number; rounds: number }> = {
    8: { sizes: [4, 4], matches: 12, rounds: 3 },
    9: { sizes: [3, 3, 3], matches: 9, rounds: 3 },
    10: { sizes: [5, 5], matches: 20, rounds: 5 },
    11: { sizes: [4, 4, 3], matches: 15, rounds: 3 },
    12: { sizes: [4, 4, 4], matches: 18, rounds: 3 },
    13: { sizes: [7, 6], matches: 36, rounds: 11 },
    14: { sizes: [7, 7], matches: 42, rounds: 11 },
    15: { sizes: [5, 5, 5], matches: 30, rounds: 5 },
    16: { sizes: [4, 4, 4, 4], matches: 24, rounds: 3 },
  };
  for (const n of [8, 9, 10, 11, 12, 13, 14, 15, 16]) {
    it(`${n} teams: ${expected[n]!.matches} matches over ${expected[n]!.rounds} rounds, no team twice in a round`, async () => {
      h.db = world(n, { max_teams: 16 });
      const r = await generate();
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const ms = groupMatches();
      expect(ms).toHaveLength(expected[n]!.matches);
      expect(ms.map((m) => m.match_number)).toEqual(ms.map((_, i) => i + 1));
      expect(Math.max(...ms.map((m) => Number(m.round_number)))).toBe(expected[n]!.rounds);
      const slots = new Map<string, Set<unknown>>();
      const counts = new Map<string, number>();
      for (const m of ms) {
        const key = `${m.group_name}|${m.round_number}`;
        const set = slots.get(key) ?? new Set();
        expect(set.has(m.team_a_id) || set.has(m.team_b_id)).toBe(false);
        set.add(m.team_a_id);
        set.add(m.team_b_id);
        slots.set(key, set);
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      for (const c of counts.values()) expect(c).toBeLessThanOrEqual(2); // 2 fields per group by default
      const groupSizes = [...new Set(ms.map((m) => m.group_name))].sort().map((g) => new Set(ms.filter((m) => m.group_name === g).flatMap((m) => [m.team_a_id, m.team_b_id])).size);
      expect(groupSizes).toEqual(expected[n]!.sizes);
      expect(tables().tournament_group_members).toHaveLength(n);
      // the answer the app already reads is unchanged: ok, message, draw
      expect(r.json).toMatchObject({ ok: true, message: `Generated groups for ${n} teams` });
      expect(Array.isArray(r.json.draw)).toBe(true);
    });
  }

  it("the top seeds are in different groups for every layout", async () => {
    for (const n of [13, 14, 15, 16]) {
      h.db = world(n, { max_teams: 16 });
      await generate();
      const members = tables().tournament_group_members!;
      const groups = new Set(members.map((m) => m.group_id));
      const top = members.filter((m) => Number(m.seed) <= groups.size).map((m) => m.group_id);
      expect(new Set(top).size).toBe(groups.size);
    }
  });

  it("refuses more paid teams than this tournament's maximum, and fewer than 8", async () => {
    h.db = world(14, { max_teams: 12 });
    const over = await generate();
    expect(over.status).toBe(400);
    expect(over.json.error).toBe("Need 8-12 paid teams, got 14");
    h.db = world(7, { max_teams: 16 });
    expect((await generate()).status).toBe(400);
    h.db = world(17, { max_teams: 16 });
    expect((await generate()).json.error).toBe("Need 8-16 paid teams, got 17");
    expect(tables().tournament_matches).toHaveLength(0);
  });

  it("an admin layout is used; one that does not add up to the paid teams is refused with a plain reason", async () => {
    h.db = world(13, { max_teams: 16, group_layout: "8,5" });
    const ok = await generate();
    expect(ok.status).toBe(200);
    expect(groupMatches()).toHaveLength(28 + 10);
    h.db = world(13, { max_teams: 16, group_layout: "7,7" });
    const bad = await generate();
    expect(bad.status).toBe(409);
    expect(bad.json.code).toBe("layout_mismatch");
    expect(String(bad.json.error)).toMatch(/add up to 14 teams but 13 teams are playing/);
    expect(tables().tournament_matches).toHaveLength(0);
  });

  it("two meetings and more fields: 14 teams, twice each, 3 fields per group", async () => {
    h.db = world(14, { max_teams: 16, group_meetings: 2, group_fields: 3 });
    const r = await generate();
    expect(r.status).toBe(200);
    expect(groupMatches()).toHaveLength(84);
    expect(r.json.format).toMatchObject({ group_matches: 84, meetings: 2, fields_per_group: 3, group_sizes: [7, 7] });
  });
});

describe("before any migration: the settings columns are missing", () => {
  it("settings read as their defaults (the database says the group columns do not exist)", async () => {
    const stub = (rowMaxTeams: unknown) =>
      ({
        from: () => ({
          select: (cols: string) => ({
            eq: () => ({
              maybeSingle: async () =>
                cols.includes("group_layout")
                  ? { data: null, error: { code: "42703", message: "column tournaments.group_layout does not exist" } }
                  : { data: { max_teams: rowMaxTeams }, error: null },
            }),
          }),
        }),
      }) as unknown as SupabaseClient;
    expect(await loadTournamentFormat(stub(14), T)).toMatchObject({ ok: true, settings: { maxTeams: 14, groupLayout: null, meetings: 1, fieldsPerGroup: 2, columnsMissing: true } });
    expect(await loadTournamentFormat(stub(null), T)).toMatchObject({ ok: true, settings: { maxTeams: 12, columnsMissing: true } });
    expect(await loadTournamentFormat(stub(99), T)).toMatchObject({ ok: true, settings: { maxTeams: 12 } });
  });

  it("Generate Groups still works: default groups, once each, 2 fields; matches saved without round numbers but in playing order", async () => {
    h.db = world(14, { max_teams: 16 });
    h.missing = { tournaments: ["group_layout", "group_meetings", "group_fields"], tournament_matches: ["round_number"], tournament_group_members: ["tiebreak_draw"] };
    const r = await generate();
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const ms = groupMatches();
    expect(ms).toHaveLength(42);
    expect(ms.every((m) => !("round_number" in m))).toBe(true);
    expect(ms.map((m) => m.match_number)).toEqual(ms.map((_, i) => i + 1));
    expect(tables().tournament_group_members!.every((m) => !("tiebreak_draw" in m))).toBe(true);
    expect(tables().tournament_group_members!.every((m) => m.seed != null)).toBe(true);
  });

  it("with everything missing, 8 to 12 teams behave exactly as before", async () => {
    h.db = world(11);
    h.missing = { tournaments: ["group_layout", "group_meetings", "group_fields"], tournament_matches: ["round_number"], tournament_group_members: ["tiebreak_draw"] };
    const r = await generate();
    expect(r.status).toBe(200);
    expect(groupMatches()).toHaveLength(15);
  });

  it("saving a group setting says what is needed; saving only the maximum still works", async () => {
    h.missing = { tournaments: ["group_layout", "group_meetings", "group_fields"] };
    const bad = await adminPost(post("/api/admin/tournaments", { action: "set_tournament_format", tournament_id: T, group_layout: "4,4" }));
    expect(bad.status).toBe(503);
    expect((await bad.json()).code).toBe("needs_migration");
    const ok = await adminPost(post("/api/admin/tournaments", { action: "set_tournament_format", tournament_id: T, max_teams: 14 }));
    expect(ok.status).toBe(200);
    expect(tables().tournaments![0]!.max_teams).toBe(14);
  });
});

describe("the knockout for every layout (stage names qf, sf, final)", () => {
  async function playGroups() {
    for (const m of groupMatches()) {
      // lower numbered team wins 1-0, so the order inside each group is the draw's order
      m.score_a = 1;
      m.score_b = 0;
      m.winner_id = m.team_a_id;
      m.completed_at = "2026-12-22T15:00:00Z";
    }
    await recalculateOutdoorGroupStandings(admin(), T);
  }
  const knockout = async () => {
    const res = await bracketPost(post("/api/admin/tournaments/bracket", { tournament_id: T, action: "generate_knockout" }));
    return { status: res.status, json: await res.json() };
  };
  const ko = () => tables().tournament_matches!.filter((m) => m.stage !== "group");

  it("14 teams, 2 groups: semi-finals A1 v B2 and B1 v A2", async () => {
    h.db = world(14, { max_teams: 16 });
    await generate();
    await playGroups();
    expect((await knockout()).status).toBe(200);
    expect(ko().map((m) => m.stage)).toEqual(["sf", "sf"]);
    const g = new Map(tables().tournament_group_members!.map((m) => [m.team_id, tables().tournament_groups!.find((x) => x.id === m.group_id)!.group_name]));
    for (const m of ko()) expect(g.get(m.team_a_id)).not.toBe(g.get(m.team_b_id));
  });

  it("15 teams, 3 groups: quarter-finals stage with two byes, 4 rows", async () => {
    h.db = world(15, { max_teams: 16 });
    await generate();
    await playGroups();
    expect((await knockout()).status).toBe(200);
    expect(ko().map((m) => m.stage)).toEqual(["qf", "qf", "qf", "qf"]);
    expect(ko().filter((m) => m.is_bye).length).toBe(2);
    for (const m of ko().filter((x) => x.is_bye)) expect(m.team_b_id).toBeNull();
    expect(ko().map((m) => m.match_number)).toEqual([1000, 1001, 1002, 1003]);
  });

  it("16 teams, 4 groups: quarter-finals, no byes, 4 rows", async () => {
    h.db = world(16, { max_teams: 16 });
    await generate();
    await playGroups();
    expect((await knockout()).status).toBe(200);
    expect(ko().map((m) => m.stage)).toEqual(["qf", "qf", "qf", "qf"]);
    expect(ko().every((m) => !m.is_bye && m.team_a_id && m.team_b_id)).toBe(true);
  });

  it("12 teams (3 groups of 4) now use the same quarter-final rule", async () => {
    h.db = world(12);
    await generate();
    await playGroups();
    await knockout();
    expect(ko().filter((m) => m.is_bye)).toHaveLength(2);
  });

  it("knockout works before the new columns exist (no stored draw, no round numbers)", async () => {
    h.db = world(14, { max_teams: 16 });
    h.missing = { tournament_matches: ["round_number"], tournament_group_members: ["tiebreak_draw"] };
    await generate();
    await playGroups();
    expect((await knockout()).status).toBe(200);
    expect(ko()).toHaveLength(2);
  });
});

describe("the 13th paid team of 12", () => {
  function checkoutWorld(paid: number, max: number): FakeDb {
    const db = world(paid, { max_teams: max });
    db.tables.tournament_captains!.push({
      id: "late", tournament_id: T, user_id: "viewer", status: "claim_submitted", captain_verified: true, expected_players: 9, payment_due_at: new Date(Date.now() + 3_600_000).toISOString(),
      tournaments: { id: T, is_active: true, title: "Frost Cup", entry_fee_cents: 999 },
    });
    // the join the route reads: the same tournament row, as the fake returns it for this captain
    return db;
  }
  const go = async () => {
    h.user = "viewer";
    const res = await checkout(req("/api/stripe/create-checkout-session", { method: "POST" }));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it("checkout is refused with a plain sentence when every place is taken, and no charge is started", async () => {
    h.db = checkoutWorld(12, 12);
    const r = await go();
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("tournament_full");
    expect(String(r.json.error)).toMatch(/already has all of its teams/);
    expect(h.stripeCreate).toBe(0);
    expect(tables().tournament_captains!.find((c) => c.id === "late")!.status).toBe("claim_submitted");
  });

  it("checkout still works while a place is free", async () => {
    h.db = checkoutWorld(11, 12);
    const r = await go();
    expect(r.status).toBe(200);
    expect(h.stripeCreate).toBe(1);
  });

  it("Mark paid refuses the extra team and says how to make room; with room it works", async () => {
    h.db = world(12, { max_teams: 12, payment_mode: "manual" });
    tables().tournament_captains!.push({ id: "late", tournament_id: T, user_id: "u99", status: "claim_submitted", captain_verified: true, team_name: "Late" });
    const full = await markCaptainPaid(admin(), { tournamentId: T, captainId: "late", actorId: "admin1" });
    expect(full).toMatchObject({ ok: false, status: 409, code: "tournament_full" });
    expect((full as { error: string }).error).toMatch(/Raise the maximum number of teams/);
    expect(tables().tournament_captains!.find((c) => c.id === "late")!.status).toBe("claim_submitted");
    tables().tournaments![0]!.max_teams = 13;
    expect(await markCaptainPaid(admin(), { tournamentId: T, captainId: "late", actorId: "admin1" })).toMatchObject({ ok: true, changed: true });
  });

  it("a card payment that already went through cannot be refused: the admins are told, and a record is kept", async () => {
    h.db = world(13, { max_teams: 12 });
    const flagged = await flagOverCapacity(admin(), T, "c13");
    expect(flagged).toBe(true);
    expect(tables().admin_audit_log![0]).toMatchObject({ action: "tournament_over_capacity", detail: { paid_teams: 13, max_teams: 12 } });
    expect(h.pushes[0]!.ids).toEqual(["admin1"]);
    expect(h.pushes[0]!.msg.body).toMatch(/13 teams have paid but the limit is 12/);
    // not over the limit: nothing happens
    h.db = world(12, { max_teams: 12 });
    h.pushes = [];
    expect(await flagOverCapacity(admin(), T, "c12")).toBe(false);
    expect(h.pushes).toHaveLength(0);
  });

  it("a test tournament is flagged in the log but never pushes", async () => {
    h.db = world(13, { max_teams: 12, slug: "test-frost" });
    await flagOverCapacity(admin(), T, "c13");
    expect(h.pushes).toHaveLength(0);
    expect(tables().admin_audit_log).toHaveLength(1);
  });

  it("capacity reads the real maximum, and no maximum means no limit (as before)", async () => {
    h.db = world(5, { max_teams: 16 });
    expect(await loadCapacity(admin(), T)).toMatchObject({ ok: true, capacity: { paid: 5, max: 16, full: false } });
    tables().tournaments![0]!.max_teams = null;
    expect(await loadCapacity(admin(), T)).toMatchObject({ ok: true, capacity: { max: null, full: false } });
  });
});

describe("what the released app reads", () => {
  it("the public tournament answer returns the real maximum in the same field (maxTeams), up to 16", async () => {
    h.db = world(9, { max_teams: 16, start_at: "2026-12-22T15:00:00.000Z", service_region: "CT" });
    h.user = "viewer";
    tables().profiles!.push({ id: "viewer", approved: true });
    const res = await publicGet(req("/api/tournament/public"));
    const j = (await res.json()) as { tournament: { maxTeams: number } | null; claimedTeams?: number };
    expect(j.tournament?.maxTeams).toBe(16);
  });

  it("the Generate Groups answer keeps ok, message and draw, and errors stay in `error` as text", async () => {
    h.db = world(9);
    const ok = await generate();
    expect(Object.keys(ok.json)).toEqual(expect.arrayContaining(["ok", "message", "draw"]));
    h.db = world(5);
    const bad = await generate();
    expect(typeof bad.json.error).toBe("string");
  });
});

describe("admin settings: number of teams and group layout", () => {
  const set = async (body: Record<string, unknown>, user = "admin1") => {
    h.user = user;
    const res = await adminPost(post("/api/admin/tournaments", { action: "set_tournament_format", tournament_id: T, ...body }));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  it("an admin sets the maximum (8 to 16), the layout, meetings and fields", async () => {
    const r = await set({ max_teams: 14, group_layout: "7,7", group_meetings: 1, group_fields: 2 });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(tables().tournaments![0]).toMatchObject({ max_teams: 14, group_layout: "7,7", group_meetings: 1, group_fields: 2 });
    expect((r.json.preview as { plan: { groupMatches: number; groupRounds: number } }).plan).toMatchObject({ groupMatches: 42, groupRounds: 11 });
    expect(tables().admin_audit_log!.some((l) => l.action === "tournament_format_set")).toBe(true);
  });

  it("a non-admin is refused on the server and nothing changes", async () => {
    const r = await set({ max_teams: 16 }, "someone");
    expect(r.status).toBe(403);
    expect(tables().tournaments![0]!.max_teams).toBe(12);
    const direct = await setTournamentFormat(admin(), { actorId: "someone", tournamentId: T, maxTeams: 16 });
    expect(direct).toMatchObject({ ok: false, status: 403 });
  });

  it("refuses a maximum outside 8 to 16, below the teams that already paid, and a layout that cannot be played", async () => {
    expect((await set({ max_teams: 17 })).status).toBe(400);
    expect((await set({ max_teams: 7 })).status).toBe(400);
    h.db = world(10);
    expect(String((await set({ max_teams: 9 })).json.error)).toMatch(/10 teams have already paid/);
    expect((await set({ group_layout: "2,6" })).status).toBe(400);
    expect((await set({ group_layout: "seven,seven" })).status).toBe(400);
    expect((await set({ group_layout: "8,8" })).status).toBe(400); // 16 teams but the maximum is 12
    expect((await set({ group_meetings: 3 })).status).toBe(400);
    expect((await set({ group_fields: 0 })).status).toBe(400);
  });

  it("an empty layout goes back to the default", async () => {
    await set({ max_teams: 14, group_layout: "7,7" });
    const r = await set({ group_layout: "" });
    expect(r.status).toBe(200);
    expect(tables().tournaments![0]!.group_layout).toBeNull();
  });

  it("after the groups are drawn, a different group setup needs confirm_wipe; the maximum does not", async () => {
    h.db = world(14, { max_teams: 16 });
    await generate();
    const blocked = await set({ group_layout: "8,6" });
    expect(blocked.status).toBe(409);
    expect(blocked.json.code).toBe("confirm_required");
    expect(String(blocked.json.error)).toMatch(/already drawn/);
    expect(tables().tournaments![0]!.group_layout).toBeUndefined();
    expect((await set({ group_layout: "8,6", confirm_wipe: true })).status).toBe(200);
    expect(tables().tournaments![0]!.group_layout).toBe("8,6");
    // saving the same value again is no change, so no confirm is needed; the maximum never needs one
    expect((await set({ max_teams: 15 })).status).toBe(200);
    // the matches were not touched by saving
    expect(groupMatches()).toHaveLength(42);
  });

  it("the preview shows matches and rounds before anything is saved", async () => {
    h.db = world(14, { max_teams: 16 });
    const p = await previewTournamentFormat(admin(), T, { layout: [8, 6], fields: 2, meetings: 1 });
    expect(p.ok && p.preview.plan).toMatchObject({ groupMatches: 28 + 15, groupRounds: 14 });
    expect(tables().tournaments![0]!.group_layout).toBeUndefined();
    h.user = "admin1";
    const res = await adminPost(post("/api/admin/tournaments", { action: "preview_tournament_format", tournament_id: T, group_layout: "7,7", group_fields: 3 }));
    const j = (await res.json()) as { preview: { plan: { groupMatches: number; groupRounds: number } } };
    expect(j.preview.plan).toMatchObject({ groupMatches: 42, groupRounds: 7 });
  });

  it("creating a tournament accepts up to 16 teams", async () => {
    const res = await adminPost(post("/api/admin/tournaments", { action: "create", title: "Big Cup", target_teams: 14, official_threshold: 12, max_teams: 16 }));
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect((await adminPost(post("/api/admin/tournaments", { action: "create", title: "Huge Cup", target_teams: 14, official_threshold: 12, max_teams: 17 }))).status).toBe(400);
  });
});
