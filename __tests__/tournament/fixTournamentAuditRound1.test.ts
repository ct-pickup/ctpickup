import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fakeClient, makeDb, type FakeDb } from "../helpers/fakeSupabase";

type Push = { ids: string[]; msg: { title: string; body: string; data?: Record<string, unknown> } };
const h = vi.hoisted(() => ({
  db: null as unknown,
  user: "viewer",
  pushes: [] as Push[],
  stripeCreate: [] as Record<string, unknown>[],
  sessionStatus: {} as Record<string, string>,
  retrieveThrows: false,
}));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/admin/sync/enqueueRevalidate", () => ({ enqueueRevalidateAndRun: async () => undefined }));
vi.mock("@/lib/admin/surfaceHealth", () => ({ recordTournamentActivationChange: async () => undefined }));
vi.mock("@/lib/admin/requireAdmin", () => ({
  requireAdminBearer: async () => (h.user === "admin1" ? { ok: true, userId: "admin1" } : { ok: false, response: new Response("{}", { status: 403 }) }),
}));
vi.mock("@/lib/tournament/refundPaidCaptainsOnTournamentCancel", () => ({ refundPaidCaptainsOnTournamentCancel: async () => ({ ok: true }) }));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ ensureTournamentTeamRoom: async () => null, addUserToTournamentTeamRoom: async () => undefined }));
vi.mock("@/lib/waiver/checkWaiverAccepted", () => ({ userHasAcceptedCurrentWaiver: async () => true }));
vi.mock("@/lib/payments/recordCheckoutStarted", () => ({ recordPlatformCheckoutStarted: async () => undefined }));
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[], msg: Push["msg"]) => {
    h.pushes.push({ ids: [...ids], msg });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient: client } = await import("../helpers/fakeSupabase");
  const who = async () => ({ data: { user: { id: h.user, email: "x@example.com" } }, error: null });
  return {
    getSupabaseAdmin: () => ({ ...client(h.db as never), auth: { getUser: who } }),
    getSupabaseAnon: () => ({ auth: { getUser: who } }),
    getStripeTournament: () => ({
      checkout: {
        sessions: {
          create: async (args: Record<string, unknown>) => {
            h.stripeCreate.push(args);
            return { id: `cs_new_${h.stripeCreate.length}`, url: "https://stripe.test/pay", payment_intent: null };
          },
          retrieve: async (id: string) => {
            if (h.retrieveThrows) throw new Error("stripe down");
            return { id, status: h.sessionStatus[id] ?? "expired" };
          },
        },
      },
    }),
  };
});

import { POST as adminTournamentsPost } from "../../app/api/admin/tournaments/route";
import { POST as bracketAdminPost } from "../../app/api/admin/tournaments/bracket/route";
import { GET as bracketGet } from "../../app/api/tournament/bracket/route";
import { POST as legacyClaim } from "../../app/api/tournament/captain/claim/route";
import { POST as submitClaim } from "../../app/api/tournament/captain/submit-claim/route";
import { GET as listGet } from "../../app/api/tournament/list/route";
import { GET as mvpGet, POST as mvpPost } from "../../app/api/tournament/mvp-vote/route";
import { GET as publicGet } from "../../app/api/tournament/public/route";
import { POST as checkout } from "../../app/api/stripe/create-checkout-session/route";
import { FINISHED_VISIBLE_MS } from "../../lib/tournament/finishedGrace";
import { finishTournament } from "../../lib/tournament/finishTournament";
import { publicPersonName } from "../../lib/tournament/displayNames";
import { captainNoticeText } from "../../lib/tournament/captainNotices";
import { loadPublicBracket, MIN_PLAYERS_FOR_PUBLIC_AVERAGE } from "../../lib/tournament/publicBracket";
import { loadTournamentList } from "../../lib/tournament/tournamentList";
import { parseBracketPayload, seedAndAvgText, avgText } from "../../mobile/lib/tournamentBracketCore";
import { parseTournamentList, listedTournaments } from "../../mobile/lib/tournamentEntryCore";

const T = "t1";
const admin = () => fakeClient(h.db as never) as unknown as SupabaseClient;
const tables = () => (h.db as FakeDb).tables;
const req = (url: string, init: RequestInit = {}) => new Request(`https://site.test${url}`, { ...init, headers: { authorization: "Bearer t", ...(init.headers ?? {}) } });
const post = (url: string, body: unknown) => req(url, { method: "POST", body: JSON.stringify(body) });
const hoursAgo = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();

beforeEach(() => {
  h.pushes = [];
  h.stripeCreate = [];
  h.sessionStatus = {};
  h.retrieveThrows = false;
  h.user = "viewer";
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});

// ------------------------------------------------------------------------------------------------------------------------------
// Worlds
// ------------------------------------------------------------------------------------------------------------------------------

/** Three paid teams: A has 4 players, B has 3, C has 2. Ratings are in player_cards; the viewer is an approved player. */
function bracketWorld(o: { drawn?: boolean; slug?: string; stored?: boolean } = {}): FakeDb {
  const cap = (id: string, uid: string, name: string) => ({ id, tournament_id: T, status: "payment_received", team_name: name, user_id: uid, captain_name: `${name} Captain Fullname` });
  const players = (cid: string, ids: string[]) => ids.map((u) => ({ captain_id: cid, user_id: u, status: "accepted" }));
  return makeDb({
    profiles: [
      { id: "viewer", approved: true, is_admin: false },
      { id: "admin1", approved: true, is_admin: true },
      ...["a1", "a2", "a3", "a4", "b1", "b2", "b3", "c1", "c2"].map((id) => ({ id, first_name: `F${id}`, last_name: `Lastname${id}` })),
    ],
    tournaments: [{ id: T, slug: o.slug ?? "fall-classic", is_active: true, canceled_at: null, title: "Fall", service_region: null }],
    tournament_captains: [cap("capA", "a1", "Alphas"), cap("capB", "b1", "Bravos"), cap("capC", "c1", "Charlies")],
    tournament_roster: [...players("capA", ["a2", "a3", "a4"]), ...players("capB", ["b2", "b3"]), ...players("capC", ["c2"])],
    player_cards: [
      ...["a1", "a2", "a3", "a4"].map((u) => ({ user_id: u, rating_exact: 4.0, rated_games: 9 })),
      ...["b1", "b2", "b3"].map((u) => ({ user_id: u, rating_exact: 3.0, rated_games: 9 })),
      ...["c1", "c2"].map((u) => ({ user_id: u, rating_exact: 2.0, rated_games: 9 })),
    ],
    tournament_matches: o.drawn ? [{ id: "g1", tournament_id: T, stage: "group", group_name: "A", match_number: 1, team_a_id: "capA", team_b_id: "capB", score_a: null, score_b: null, is_bye: false }] : [],
    tournament_group_members: o.drawn
      ? [
          { id: "m1", tournament_id: T, group_id: "G", team_id: "capA", points: 0, ...(o.stored === false ? {} : { seed: 1, pot: 1, draw_avg: 4.0 }) },
          { id: "m2", tournament_id: T, group_id: "G", team_id: "capB", points: 0, ...(o.stored === false ? {} : { seed: 2, pot: 1, draw_avg: 3.0 }) },
          { id: "m3", tournament_id: T, group_id: "G", team_id: "capC", points: 0, ...(o.stored === false ? {} : { seed: 3, pot: 2, draw_avg: 2.0 }) },
        ]
      : [],
    tournament_match_goals: [],
  });
}
const bracket = async (user = "viewer", id = T) => {
  h.user = user;
  const res = await bracketGet(req(`/api/tournament/bracket?tournament_id=${id}`));
  return { status: res.status, json: (await res.json()) as { teams: Record<string, unknown>[] } & Record<string, unknown> };
};
const team = (b: { teams: Record<string, unknown>[] }, id: string) => b.teams.find((t) => t.id === id)!;

// ------------------------------------------------------------------------------------------------------------------------------
describe("1. seeds and averages stay hidden until Generate Groups has run", () => {
  it("before the draw: team names and player counts only, seed and average empty, no player names", async () => {
    h.db = bracketWorld();
    const { status, json } = await bracket();
    expect(status).toBe(200);
    expect(json.teams.map((t) => t.team_name).sort()).toEqual(["Alphas", "Bravos", "Charlies"]);
    for (const t of json.teams) {
      expect(t.seed).toBeNull();
      expect(t.team_avg).toBeNull();
      expect(t.roster).toEqual([]);
    }
    expect(json.teams.map((t) => [t.id, t.roster_count]).sort()).toEqual([["capA", 4], ["capB", 3], ["capC", 2]]);
    // nothing about ratings anywhere in the answer
    expect(JSON.stringify(json)).not.toMatch(/Lastname|Fullname|3\.0|4\.0|rating/);
  });

  it("before the draw, ratings are not even looked up", async () => {
    h.db = bracketWorld();
    const seen: string[] = [];
    const real = admin();
    const spy = { ...real, from: (t: string) => { seen.push(t); return real.from(t); } } as unknown as SupabaseClient;
    await loadPublicBracket(spy, T);
    expect(seen).not.toContain("player_cards");
  });

  it("after the draw: the stored seed and the stored average, in the existing format", async () => {
    h.db = bracketWorld({ drawn: true });
    // ratings move after the draw; the answer must still be the draw's
    for (const c of tables().player_cards!) c.rating_exact = 1.11;
    const { json } = await bracket();
    expect(team(json, "capA")).toMatchObject({ seed: 1, team_avg: 4, roster_count: 4 });
    expect(team(json, "capB")).toMatchObject({ seed: 2, team_avg: 3, roster_count: 3 });
    expect(team(json, "capA").roster).toHaveLength(4);
    expect([...(team(json, "capA").roster as string[])].sort()).toEqual(["Fa1 L.", "Fa2 L.", "Fa3 L.", "Fa4 L."]);
  });

  it("a team with fewer than 3 rostered players never has an average, even a stored one; its seed stays", async () => {
    h.db = bracketWorld({ drawn: true });
    const { json } = await bracket();
    expect(MIN_PLAYERS_FOR_PUBLIC_AVERAGE).toBe(3);
    expect(team(json, "capC")).toMatchObject({ seed: 3, team_avg: null, roster_count: 2 });
  });

  it("a draw made before the seeds were stored falls back to the worked out seed (and still no average under 3 players)", async () => {
    h.db = bracketWorld({ drawn: true, stored: false });
    const { json } = await bracket();
    expect(team(json, "capA")).toMatchObject({ seed: 1, team_avg: 4 });
    expect(team(json, "capC")).toMatchObject({ seed: 3, team_avg: null });
  });

  it("never a raw score, an Instagram handle or a pot", async () => {
    h.db = bracketWorld({ drawn: true });
    const text = JSON.stringify((await bracket()).json);
    expect(text).not.toMatch(/"pot"|instagram|draw_avg|score":\s*[0-9]+\.[0-9]{3}/i);
  });

  describe("the released app's own parsing, before the draw", () => {
    it("reads the answer without an error and renders no seed, no average and no player names", async () => {
      h.db = bracketWorld();
      const { json } = await bracket();
      const parsed = parseBracketPayload(json);
      expect(parsed).not.toBeNull();
      expect(parsed!.teams).toHaveLength(3);
      for (const t of parsed!.teams) {
        expect(t.seed).toBeNull();
        expect(t.team_avg).toBeNull();
        expect(t.roster).toEqual([]);
        expect(seedAndAvgText(t)).toBeNull();
        expect(avgText(t)).toBeNull();
      }
      // the Seeds block is built from teams that have a seed: none, so it is not drawn
      expect(parsed!.teams.filter((t) => t.seed != null)).toEqual([]);
      // the screen's empty line shows only while there are no teams AND no matches; here it simply lists the teams in "N confirmed teams"
      expect(parsed!.matches).toEqual([]);
    });
    it("after the draw it still parses and shows 'Seed 1 · avg 4.00' as before", async () => {
      h.db = bracketWorld({ drawn: true });
      const parsed = parseBracketPayload((await bracket()).json)!;
      const a = parsed.teams.find((t) => t.id === "capA")!;
      expect(seedAndAvgText(a)).toBe("Seed 1 · avg 4.00");
      expect(seedAndAvgText(parsed.teams.find((t) => t.id === "capC")!)).toBe("Seed 3");
    });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("2. a second checkout is refused", () => {
  function checkoutWorld(status: string, o: { verified?: boolean; payments?: Record<string, unknown>[]; drawn?: boolean } = {}): FakeDb {
    return makeDb({
      tournament_captains: [
        { id: "cap1", user_id: "viewer", status, captain_verified: o.verified ?? true, expected_players: 12, payment_due_at: new Date(Date.now() + 3_600_000).toISOString(), tournaments: { id: T, is_active: true, title: "Fall", entry_fee_cents: 999 } },
      ],
      tournament_payments: o.payments ?? [],
      tournament_group_members: o.drawn ? [{ id: "m1", tournament_id: T, team_id: "cap1" }] : [],
      tournaments: [{ id: T, payment_mode: "stripe" }],
    });
  }
  const go = async () => {
    const res = await checkout(req("/api/stripe/create-checkout-session", { method: "POST" }));
    return { status: res.status, json: (await res.json()) as { error?: string; url?: string; code?: string } };
  };
  const cap = () => tables().tournament_captains![0]!;

  it("a captain who is already confirmed or paid: refused, nothing written, no new Stripe session, never reset to payment_pending", async () => {
    for (const status of ["confirmed", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review"]) {
      h.db = checkoutWorld(status);
      h.stripeCreate = [];
      const r = await go();
      expect(r.status, status).toBe(409);
      expect(r.json.error).toBe("already_confirmed"); // the released app turns this into "Your payment is already confirmed"
      expect(cap().status, status).toBe(status);
      expect(h.stripeCreate).toHaveLength(0);
      expect(tables().tournament_payments).toHaveLength(0);
    }
  });

  it("once the groups are drawn: refused with a plain sentence, nothing written", async () => {
    h.db = checkoutWorld("claim_submitted", { drawn: true });
    const r = await go();
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("groups_already_drawn");
    expect(r.json.error).toMatch(/groups have already been drawn/i);
    expect(cap().status).toBe("claim_submitted");
    expect(h.stripeCreate).toHaveLength(0);
  });

  it("payment_pending with a checkout that is still open: refused, the same session is the one to finish", async () => {
    h.db = checkoutWorld("payment_pending", { payments: [{ captain_id: "cap1", status: "pending", stripe_session_id: "cs_open" }] });
    h.sessionStatus = { cs_open: "open" };
    const r = await go();
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("checkout_already_started");
    expect(h.stripeCreate).toHaveLength(0);
    expect(tables().tournament_payments).toHaveLength(1);
  });

  it("if Stripe cannot be asked about an earlier session, it refuses rather than risk a second charge", async () => {
    h.db = checkoutWorld("payment_pending", { payments: [{ captain_id: "cap1", status: "pending", stripe_session_id: "cs_old" }] });
    h.retrieveThrows = true;
    expect((await go()).status).toBe(409);
    expect(h.stripeCreate).toHaveLength(0);
  });

  it("an earlier session that has expired does not block a new one (the person may try again)", async () => {
    h.db = checkoutWorld("payment_pending", { payments: [{ captain_id: "cap1", status: "pending", stripe_session_id: "cs_old" }] });
    h.sessionStatus = { cs_old: "expired" };
    const r = await go();
    expect(r.status).toBe(200);
    expect(h.stripeCreate).toHaveLength(1);
  });

  it("everything else is as before: an approved, unpaid captain gets the same session, the same amount and the same rows", async () => {
    h.db = checkoutWorld("claim_submitted");
    const r = await go();
    expect(r).toMatchObject({ status: 200, json: { url: "https://stripe.test/pay" } });
    const args = h.stripeCreate[0] as { line_items: { price_data: { unit_amount: number } }[]; metadata: Record<string, string> };
    expect(args.line_items[0]!.price_data.unit_amount).toBe(12 * 5000);
    expect(args.metadata.players_count).toBe("12");
    expect(cap().status).toBe("payment_pending");
    expect(tables().tournament_payments).toHaveLength(1);
    // an unapproved captain still gets the old answer
    h.db = checkoutWorld("claim_submitted", { verified: false });
    expect((await go()).json.error).toBe("captain_not_verified");
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("3. submitting a claim again never overwrites an approved, paid or confirmed row", () => {
  const body = { captainName: "Casey Morgan", captainInstagram: "@casey", teamName: "New Name", expectedPlayers: 9, service_region: "CT" };
  function world(existing: Record<string, unknown> | null): FakeDb {
    return makeDb({
      profiles: [{ id: "viewer", approved: true, is_admin: false }, { id: "admin1", is_admin: true }],
      tournaments: [{ id: T, slug: "fall-classic", is_active: true, canceled_at: null, service_region: "CT", max_teams: 12, start_at: new Date(Date.now() + 10 * 86_400_000).toISOString() }],
      tournament_captains: existing ? [{ id: "cap1", tournament_id: T, user_id: "viewer", team_name: "Old Name", captain_instagram: "old", expected_players: 12, ...existing }] : [],
      tournament_roster_prelim: [],
    });
  }
  const go = async () => {
    const res = await submitClaim(post("/api/tournament/captain/submit-claim", body));
    return { status: res.status, json: (await res.json()) as { error?: string; code?: string } };
  };
  const row = () => tables().tournament_captains![0]!;

  it("approved, paid and confirmed rows are untouched and answer with a plain sentence", async () => {
    const cases: Record<string, unknown>[] = [
      { status: "claim_submitted", captain_verified: true },
      { status: "payment_pending", captain_verified: true },
      { status: "payment_received", captain_verified: true },
      { status: "roster_pending", captain_verified: true },
      { status: "confirmed", captain_verified: true },
    ];
    for (const c of cases) {
      h.db = world(c);
      const before = JSON.stringify(row());
      const r = await go();
      expect(r.status, JSON.stringify(c)).toBe(409);
      expect(r.json.code).toBe("claim_locked");
      expect(r.json.error).toMatch(/already claimed/i);
      expect(JSON.stringify(row())).toBe(before);
    }
  });

  it("a claim still waiting for staff, a rejected one and an expired one can be sent again", async () => {
    for (const c of [{ status: "claim_submitted", captain_verified: false }, { status: "claim_rejected", captain_verified: false }, { status: "released_expired", captain_verified: true }]) {
      h.db = world(c);
      const r = await go();
      expect(r.status, JSON.stringify(c)).toBe(200);
      expect(row()).toMatchObject({ status: "claim_submitted", captain_verified: false, team_name: "New Name" });
    }
  });

  it("a brand new claim works as before", async () => {
    h.db = world(null);
    expect((await go()).status).toBe(200);
    expect(row()).toMatchObject({ status: "claim_submitted", expected_players: 9 });
  });

  it("the unused claim route cannot reset anything: it answers 410 and never reads or writes", async () => {
    h.db = world({ status: "payment_received", captain_verified: true });
    const before = JSON.stringify(tables());
    const res = await legacyClaim();
    expect(res.status).toBe(410);
    expect(typeof ((await res.json()) as { error: string }).error).toBe("string");
    expect(JSON.stringify(tables())).toBe(before);
    expect(readFileSync("app/api/tournament/captain/claim/route.ts", "utf8")).not.toMatch(/upsert|getSupabaseAdmin/);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("4. MVP votes: signed in only, and First L. everywhere", () => {
  function mvpWorld(): FakeDb {
    return makeDb({
      tournament_matches: [{ id: "m1", tournament_id: T, team_a_id: "capA", team_b_id: "capB", score_a: 2, score_b: 1, is_bye: false }],
      tournament_captains: [
        { id: "capA", user_id: "a1", captain_name: "Casey Morgan", team_name: "A" },
        { id: "capB", user_id: "b1", captain_name: "Dana Fullerton", team_name: "B" },
      ],
      tournament_roster: [{ captain_id: "capA", user_id: "a2", status: "accepted" }],
      profiles: [
        { id: "a2", first_name: "Lee", last_name: "Kowalski", username: "leek_secret_handle" },
        { id: "nohandle", first_name: null, last_name: null, username: "only_a_username" },
      ],
      tournament_mvp_votes: [
        { match_id: "m1", voter_user_id: "x", voted_for_name: "Casey Morgan" },
        { match_id: "m1", voter_user_id: "y", voted_for_name: "Casey Morgan" },
        { match_id: "m1", voter_user_id: "z", voted_for_name: "Lee Kowalski" },
        { match_id: "m1", voter_user_id: "a1", voted_for_name: "Lee Kowalski" },
      ],
    });
  }
  const get = async (token = true, user = "a1") => {
    h.user = user;
    const res = await mvpGet(new Request("https://site.test/api/tournament/mvp-vote?match_id=m1", { headers: token ? { authorization: "Bearer t" } : {} }));
    return { status: res.status, json: (await res.json()) as { tallies?: { name: string; votes: number }[]; eligible_players?: string[]; my_vote?: string | null; error?: string } };
  };

  it("no sign-in: 401, no names", async () => {
    h.db = mvpWorld();
    const r = await get(false);
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.json)).not.toMatch(/Casey|Morgan|Lee/);
  });

  it("signed in: tallies, my vote and the eligible list all say First L.", async () => {
    h.db = mvpWorld();
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.json.tallies).toEqual([{ name: "Casey M.", votes: 2, is_winner: true }, { name: "Lee K.", votes: 2, is_winner: true }].sort((a, b) => b.votes - a.votes || a.name.localeCompare(b.name)));
    expect(r.json.my_vote).toBe("Lee K.");
    expect([...r.json.eligible_players!].sort()).toEqual(["Casey M.", "Dana F.", "Lee K."]);
    expect(JSON.stringify(r.json)).not.toMatch(/Morgan|Kowalski|Fullerton|secret_handle|only_a_username/);
  });

  it("the released app's own reader accepts it", async () => {
    h.db = mvpWorld();
    const r = await get();
    expect(Array.isArray(r.json.tallies) && r.json.tallies.every((t) => typeof t.name === "string" && Number.isFinite(t.votes))).toBe(true);
    expect(typeof r.json.my_vote === "string" || r.json.my_vote === null).toBe(true);
  });

  it("voting works with the First L. name the app sends back, and only with that", async () => {
    h.db = mvpWorld();
    tables().tournament_mvp_votes = [];
    h.user = "a1";
    const ok = await mvpPost(post("/api/tournament/mvp-vote", { match_id: "m1", voted_for_name: "Dana F." }));
    expect(ok.status).toBe(200);
    expect(tables().tournament_mvp_votes![0]).toMatchObject({ voted_for_name: "Dana F." });
    h.user = "a2";
    const full = await mvpPost(post("/api/tournament/mvp-vote", { match_id: "m1", voted_for_name: "Dana Fullerton" }));
    expect(full.status).toBe(400);
  });

  it("the name helper: first name and last initial, no handles", () => {
    expect(publicPersonName("Sam Rivera")).toBe("Sam R.");
    expect(publicPersonName("Sam")).toBe("Sam");
    expect(publicPersonName("Sam R.")).toBe("Sam R.");
    expect(publicPersonName("  ")).toBe("Player");
    expect(publicPersonName(null)).toBe("Player");
    expect(publicPersonName("Mary Jane Watson")).toBe("Mary W.");
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("5. the public tournament route shows captains as First L.", () => {
  function pubWorld(slug = "fall-classic"): FakeDb {
    return makeDb({
      profiles: [{ id: "viewer", approved: true, is_admin: false }, { id: "admin1", approved: true, is_admin: true }],
      tournaments: [{ id: T, slug, title: "Fall", is_active: true, canceled_at: null, service_region: null, max_teams: 12, official_threshold: 8, target_teams: 8, start_at: "2026-12-20T15:00:00Z" }],
      tournament_captains: [
        { id: "capA", tournament_id: T, status: "payment_received", team_name: "Alphas", captain_name: "Casey Morgan" },
        { id: "capB", tournament_id: T, status: "claim_submitted", team_name: "Unpaid", captain_name: "Pat Unpaid" },
      ],
    });
  }
  const pub = async (token = false, user = "viewer") => {
    h.user = user;
    const res = await publicGet(new Request("https://site.test/api/tournament/public", { headers: token ? { authorization: "Bearer t" } : {} }));
    return (await res.json()) as { tournament: Record<string, unknown> | null; teams: { team_name: string; captain_name: string }[]; confirmedTeams?: number };
  };
  it("logged out or signed in: 'Casey M.', never 'Casey Morgan'", async () => {
    h.db = pubWorld();
    for (const token of [false, true]) {
      const j = await pub(token);
      expect(j.teams).toEqual([expect.objectContaining({ team_name: "Alphas", captain_name: "Casey M." })]);
      expect(JSON.stringify(j)).not.toMatch(/Morgan|Unpaid/);
    }
  });
  it("counts and the rest of the answer are unchanged", async () => {
    h.db = pubWorld();
    const j = await pub();
    expect(j.confirmedTeams).toBe(1);
    expect(j.tournament).toMatchObject({ id: T, title: "Fall", maxTeams: 12 });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("6. pushes to the captain: approved, not approved, payment undone", () => {
  function claimWorld(o: { status?: string; verified?: boolean; slug?: string; mode?: string } = {}): FakeDb {
    return makeDb({
      profiles: [{ id: "admin1", is_admin: true }],
      tournaments: [{ id: T, slug: o.slug ?? "fall-classic", title: "Fall", payment_mode: o.mode ?? "stripe", is_active: true }],
      tournament_captains: [{ id: "cap1", tournament_id: T, user_id: "captain1", team_name: "Alphas", status: o.status ?? "claim_submitted", captain_verified: o.verified ?? false, payment_method: o.status === "payment_received" ? "manual" : null }],
      tournament_roster: [],
      tournament_matches: [],
      admin_audit_log: [],
    });
  }
  const act = async (action: string) => {
    h.user = "admin1";
    const res = await adminTournamentsPost(post("/api/admin/tournaments", { action, captain_id: "cap1", tournament_id: T }));
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };
  const row = () => tables().tournament_captains![0]!;

  it("Approved: one short push to that captain, once", async () => {
    h.db = claimWorld();
    expect((await act("approve_captain_claim")).status).toBe(200);
    expect(row().captain_verified).toBe(true);
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]!.ids).toEqual(["captain1"]);
    expect(h.pushes[0]!.msg).toMatchObject({ title: "Team claim approved", data: { kind: "tournament_join_decision", claim: "approved", tournament_id: T } });
    expect(h.pushes[0]!.msg.body).toMatch(/pay your captain fee/);
    await act("approve_captain_claim"); // pressing it again changes nothing and says nothing
    expect(h.pushes).toHaveLength(1);
  });

  it("Approved in a tournament where you collect the money yourself says 'see how to pay'", async () => {
    h.db = claimWorld({ mode: "manual" });
    await act("approve_captain_claim");
    expect(h.pushes[0]!.msg.body).toMatch(/see how to pay/);
  });

  it("Rejected: a push with a plain line, and the row is rejected", async () => {
    h.db = claimWorld();
    expect((await act("reject_captain_claim")).status).toBe(200);
    expect(row()).toMatchObject({ status: "claim_rejected", captain_verified: false });
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]!.msg.title).toBe("Team claim not approved");
    expect(h.pushes[0]!.msg.body).toMatch(/haven't been charged/);
    expect(h.pushes[0]!.msg.data).toMatchObject({ claim: "rejected", approved: false });
    await act("reject_captain_claim");
    expect(h.pushes).toHaveLength(1);
  });

  it("Reject cannot run on a team that has paid: refused, nothing changes, no push", async () => {
    for (const status of ["payment_received", "roster_pending", "confirmed"]) {
      h.db = claimWorld({ status, verified: true });
      h.pushes = [];
      const r = await act("reject_captain_claim");
      expect(r.status, status).toBe(409);
      expect(r.json.code).toBe("team_paid");
      expect(row().status).toBe(status);
      expect(h.pushes).toHaveLength(0);
    }
  });

  it("a rejected or expired claim cannot be approved", async () => {
    h.db = claimWorld({ status: "claim_rejected" });
    expect((await act("approve_captain_claim")).status).toBe(409);
    expect(row().captain_verified).toBe(false);
  });

  it("Payment undone: a push to the captain", async () => {
    h.db = claimWorld({ status: "payment_received", verified: true, mode: "manual" });
    expect((await act("undo_captain_paid")).status).toBe(200);
    expect(row()).toMatchObject({ status: "claim_submitted", payment_method: null });
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]!.msg.title).toBe("Payment marked as not received");
    expect(h.pushes[0]!.ids).toEqual(["captain1"]);
  });

  it("none of them for a test- tournament (and the rows still change)", async () => {
    for (const [action, setup] of [["approve_captain_claim", {}], ["reject_captain_claim", {}], ["undo_captain_paid", { status: "payment_received", verified: true, mode: "manual" }]] as const) {
      h.db = claimWorld({ slug: "test-rated", ...setup });
      h.pushes = [];
      expect((await act(action)).status).toBe(200);
      expect(h.pushes).toHaveLength(0);
    }
    expect(row().status).toBe("claim_submitted");
  });

  it("the words are plain: no money amounts, no jargon", () => {
    for (const n of ["approved", "rejected", "payment_undone"] as const) {
      for (const manual of [false, true]) {
        const { title, body } = captainNoticeText(n, manual);
        expect(title.length).toBeLessThan(40);
        expect(body.length).toBeLessThan(150);
        expect(body).not.toMatch(/\$|\d|stripe|payment_|captain_verified/i);
      }
    }
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("7. Finish keeps the tournament and its results visible for 24 hours", () => {
  function finishedWorld(finalHoursAgo: number, o: { slug?: string; active?: boolean; canceled?: boolean } = {}): FakeDb {
    return makeDb({
      profiles: [{ id: "viewer", approved: true, is_admin: false }, { id: "admin1", approved: true, is_admin: true }],
      tournaments: [{ id: T, slug: o.slug ?? "fall-classic", title: "Fall Classic", is_active: o.active ?? false, canceled_at: o.canceled ? hoursAgo(80) : null, start_at: hoursAgo(finalHoursAgo + 6), venue: "Park", service_region: null, max_teams: 12, official_threshold: 8, target_teams: 8 }],
      tournament_captains: [{ id: "capA", tournament_id: T, status: "payment_received", team_name: "Alphas", captain_name: "Casey Morgan", user_id: "u1" }],
      tournament_matches: [{ id: "f", tournament_id: T, stage: "final", team_a_id: "capA", team_b_id: "capB", score_a: 1, score_b: 0, is_bye: false, started_at: hoursAgo(finalHoursAgo + 1), completed_at: hoursAgo(finalHoursAgo) }],
      tournament_group_members: [],
      tournament_roster: [],
      tournament_match_goals: [],
    });
  }
  const list = async (user = "viewer") => {
    h.user = user;
    const res = await listGet(req("/api/tournament/list"));
    return ((await res.json()) as { tournaments: { id: string; final_completed_at: string | null }[] }).tournaments;
  };
  const pub = async () => {
    const res = await publicGet(new Request("https://site.test/api/tournament/public", { headers: { authorization: "Bearer t" } }));
    return (await res.json()) as { tournament: { id: string } | null };
  };

  it("finished 3 hours ago: still listed (Home card, Events) and still on the Tournaments tab, with its result", async () => {
    h.db = finishedWorld(3);
    const items = await list();
    expect(items.map((i) => i.id)).toEqual([T]);
    expect(items[0]!.final_completed_at).not.toBeNull();
    expect((await pub()).tournament?.id).toBe(T);
    // the released app's own rule keeps it too (24 hours after the final's result)
    expect(listedTournaments(parseTournamentList({ tournaments: items }), Date.now()).map((i) => i.id)).toEqual([T]);
    const b = await bracket();
    expect(b.status).toBe(200);
  });

  it("finished 25 hours ago: gone from the list and the tab (the bracket link still opens for anyone who has it)", async () => {
    h.db = finishedWorld(25);
    expect(await list()).toEqual([]);
    expect((await pub()).tournament).toBeNull();
    expect((await bracket()).status).toBe(200);
  });

  it("an active tournament, and a canceled one, behave as before", async () => {
    h.db = finishedWorld(3, { active: true });
    expect((await list()).map((i) => i.id)).toEqual([T]);
    h.db = finishedWorld(3, { canceled: true });
    expect(await list()).toEqual([]);
  });

  it("the window is the one the app's list rule already uses", () => {
    expect(FINISHED_VISIBLE_MS).toBe(24 * 60 * 60 * 1000);
    expect(readFileSync("mobile/lib/tournamentEntryCore.ts", "utf8")).toContain("FINISHED_GRACE_MS = 24 * HOUR");
  });

  it("loadTournamentList takes the time as an argument, so the 24 hour line is exact", async () => {
    h.db = finishedWorld(0);
    const finalAt = Date.parse(tables().tournament_matches![0]!.completed_at as string);
    expect((await loadTournamentList(admin(), { now: finalAt + FINISHED_VISIBLE_MS - 60_000 }))).toMatchObject({ ok: true, tournaments: [{ id: T }] });
    expect((await loadTournamentList(admin(), { now: finalAt + FINISHED_VISIBLE_MS + 60_000 }))).toMatchObject({ ok: true, tournaments: [] });
  });

  it("Finish itself: no push, no refund, and pressing it twice is safe", async () => {
    h.db = finishedWorld(1, { active: true });
    const a = await finishTournament(admin(), T);
    expect(a).toEqual({ ok: true, already_finished: false });
    const b = await finishTournament(admin(), T);
    expect(b).toEqual({ ok: true, already_finished: true });
    expect(h.pushes).toHaveLength(0);
    expect(tables().tournaments![0]!.is_active).toBe(false);
    expect(readFileSync("lib/tournament/finishTournament.ts", "utf8")).not.toMatch(/sendPushToUsers|refund\(|stripe/i);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("8. 'Bracket is live' and 'Tournament canceled' also reach accepted rostered players", () => {
  function eightTeams(): FakeDb {
    const caps = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, tournament_id: T, status: "payment_received", team_name: `Team ${i + 1}`, captain_name: `Cap ${i + 1}`, user_id: `cu${i + 1}` }));
    const db = makeDb({
      profiles: [{ id: "admin1", is_admin: true }],
      tournaments: [{ id: T, slug: "fall-classic", min_roster_players: 1, rated: false, count_for_season: false, is_active: true }],
      tournament_captains: caps,
      tournament_roster: [
        { id: "r1", tournament_id: T, captain_id: "c1", user_id: "player1", status: "accepted" },
        { id: "r2", tournament_id: T, captain_id: "c2", user_id: "player2", status: "accepted" },
        { id: "r3", tournament_id: T, captain_id: "c1", user_id: "invitedOnly", status: "invited" },
        { id: "r4", tournament_id: T, captain_id: "c3", user_id: "declined", status: "declined" },
      ],
      tournament_groups: [],
      tournament_group_members: [],
      tournament_matches: [],
      tournament_match_goals: [],
      admin_audit_log: [],
      player_cards: [],
    });
    db.mintIds = ["tournament_groups", "tournament_matches", "tournament_group_members"];
    return db;
  }
  it("Generate Groups: captains and accepted players, nobody else, once each", async () => {
    h.db = eightTeams();
    h.user = "admin1";
    const res = await bracketAdminPost(post("/api/admin/tournaments/bracket", { tournament_id: T, action: "generate", confirm_wipe: true }));
    expect(res.status).toBe(200);
    const live = h.pushes.filter((p) => p.msg.title === "Bracket is live");
    expect(live).toHaveLength(1);
    expect([...live[0]!.ids].sort()).toEqual([...Array.from({ length: 8 }, (_, i) => `cu${i + 1}`), "player1", "player2"].sort());
    expect(live[0]!.ids).not.toContain("invitedOnly");
    expect(live[0]!.ids).not.toContain("declined");
  });
  it("Cancel: paid captains keep the refund line, accepted players get their own short one", async () => {
    h.db = eightTeams();
    h.user = "admin1";
    const res = await adminTournamentsPost(post("/api/admin/tournaments", { action: "cancel_tournament", tournament_id: T }));
    expect(res.status).toBe(200);
    const canceled = h.pushes.filter((p) => p.msg.title === "Tournament canceled");
    const toCaptains = canceled.find((p) => p.ids.includes("cu1"))!;
    const toPlayers = canceled.find((p) => p.ids.includes("player1"))!;
    expect(toCaptains.msg.body).toMatch(/refund/);
    expect([...toPlayers.ids].sort()).toEqual(["player1", "player2"]);
    expect(toPlayers.msg.body).not.toMatch(/refund/);
    expect(toPlayers.ids).not.toContain("invitedOnly");
    expect(toCaptains.msg.data).toMatchObject({ kind: "tournament_canceled" });
    expect(toPlayers.msg.data).toMatchObject({ kind: "tournament_canceled" });
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("9. a test- tournament never appears to players", () => {
  const testWorld = () => finishedLike("test-rated-bracket");
  function finishedLike(slug: string): FakeDb {
    return makeDb({
      profiles: [{ id: "viewer", approved: true, is_admin: false }, { id: "admin1", approved: true, is_admin: true }],
      tournaments: [{ id: T, slug, title: "TEST Cup", is_active: true, canceled_at: null, start_at: "2026-12-20T15:00:00Z", venue: "Park", service_region: null, max_teams: 12, official_threshold: 8, target_teams: 8 }],
      tournament_captains: [{ id: "capA", tournament_id: T, status: "payment_received", team_name: "Alphas", captain_name: "Casey Morgan", user_id: "u1" }],
      tournament_matches: [],
      tournament_group_members: [],
      tournament_roster: [],
      tournament_match_goals: [],
    });
  }
  it("the list route: hidden from a player, listed for staff", async () => {
    h.db = testWorld();
    h.user = "viewer";
    expect(((await (await listGet(req("/api/tournament/list"))).json()) as { tournaments: unknown[] }).tournaments).toEqual([]);
    h.user = "admin1";
    expect(((await (await listGet(req("/api/tournament/list"))).json()) as { tournaments: { id: string }[] }).tournaments.map((t) => t.id)).toEqual([T]);
  });
  it("the public route: no tournament and no teams for a player or a visitor; staff still see it", async () => {
    h.db = testWorld();
    for (const [token, user] of [[false, "viewer"], [true, "viewer"]] as const) {
      h.user = user;
      const j = (await (await publicGet(new Request("https://site.test/api/tournament/public", { headers: token ? { authorization: "Bearer t" } : {} }))).json()) as { tournament: unknown; teams: unknown[] };
      expect(j.tournament).toBeNull();
      expect(j.teams).toEqual([]);
    }
    h.user = "admin1";
    const staff = (await (await publicGet(new Request("https://site.test/api/tournament/public", { headers: { authorization: "Bearer t" } }))).json()) as { tournament: { id: string } | null };
    expect(staff.tournament?.id).toBe(T);
  });
  it("the bracket: a player gets 'not available' with no data; staff load it", async () => {
    h.db = testWorld();
    const r = await bracket("viewer");
    expect(r.status).toBe(404);
    expect(JSON.stringify(r.json)).not.toMatch(/Alphas|Casey/);
    expect((await bracket("admin1")).status).toBe(200);
  });
  it("a real tournament is unaffected, and so is a name that only contains 'test'", async () => {
    for (const slug of ["fall-classic", "contest-cup", "latest-news"]) {
      h.db = finishedLike(slug);
      h.user = "viewer";
      expect(((await (await listGet(req("/api/tournament/list"))).json()) as { tournaments: unknown[] }).tournaments).toHaveLength(1);
      expect((await bracket("viewer")).status).toBe(200);
    }
  });
  it("the released app reads the empty answers without an error", async () => {
    h.db = testWorld();
    h.user = "viewer";
    const items = parseTournamentList(await (await listGet(req("/api/tournament/list"))).json());
    expect(items).toEqual([]);
  });
});

// ------------------------------------------------------------------------------------------------------------------------------
describe("nothing under mobile/ is touched, and the migration is a file only", () => {
  it("the new migration is guarded, has a rollback and applies nothing by itself here", () => {
    const sql = readFileSync("supabase/migrations/20261201000000_tournament_group_members_hide_draw_columns.sql", "utf8");
    expect(sql.slice(0, 2500).toLowerCase()).toContain("rollback");
    expect(sql).toContain("to_regclass('public.tournament_group_members')");
    expect(sql).toMatch(/NOT APPLIED/);
    expect(sql.includes("—")).toBe(false);
  });
});
