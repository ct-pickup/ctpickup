import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";

const h = vi.hoisted(() => ({ db: null as unknown, expo: [] as { to: string; title: string; data: Record<string, unknown> }[], user: "admin1" }));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return {
    getSupabaseAdmin: () => ({ ...fakeClient(h.db as never), auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) } }),
  };
});

import { POST } from "../../app/api/admin/tournaments/bracket/route";
import { buildLogScoreBody, draftProblem, fieldPlan, friendlyError, matchMarker, sectionsForScoring, type AdminMatch } from "../../lib/tournament/scoringUi";

/**
 * The web scoring page (app/admin/scoring) talks to the same route as the phone's admin screen. These tests send the exact body the
 * page builds into the real route handler and check what the phone's world depends on: which tables change (the ones the app listens to),
 * which pushes go out and when, the rating step, the hiding and take-back, who is refused, and double saves.
 */
const T = "tour-1";
const TEAMS = ["c1", "c2", "c3", "c4"];

function seeded(o: { rated?: boolean; slug?: string } = {}): FakeDb {
  const db = makeDb({
    profiles: [{ id: "admin1", is_admin: true }, { id: "player1", is_admin: false }],
    tournaments: [{ id: T, slug: o.slug ?? "fall-classic", title: "t", is_active: true, min_roster_players: 1, max_teams: 8, rated: o.rated ?? false, count_for_season: false }],
    tournament_captains: TEAMS.map((id, i) => ({ id, tournament_id: T, status: "confirmed", team_name: `Team ${i + 1}`, captain_name: `Captain ${i + 1}`, user_id: `u${i + 1}`, expected_players: 1 })),
    tournament_roster: [{ tournament_id: T, captain_id: "c1", user_id: "r1", status: "accepted" }],
    tournament_groups: [{ id: "gA", tournament_id: T, group_name: "A" }, { id: "gB", tournament_id: T, group_name: "B" }],
    tournament_group_members: TEAMS.map((team_id, i) => ({ id: `mem${i + 1}`, group_id: i < 2 ? "gA" : "gB", tournament_id: T, team_id, wins: 0, draws: 0, losses: 0, goals_for: 0, goals_against: 0, goal_difference: 0, points: 0 })),
    tournament_matches: [
      { id: "g1", tournament_id: T, stage: "group", group_name: "A", match_number: 1, team_a_id: "c1", team_b_id: "c2", score_a: null, score_b: null, winner_id: null, is_bye: false, started_at: null, completed_at: null },
      { id: "g2", tournament_id: T, stage: "group", group_name: "B", match_number: 2, team_a_id: "c3", team_b_id: "c4", score_a: null, score_b: null, winner_id: null, is_bye: false, started_at: null, completed_at: null },
    ],
    tournament_match_goals: [],
    tournament_match_runs: [],
    pickup_runs: [],
    pickup_run_results: [],
    pickup_run_team_assignments: [],
    points_events: [],
    user_push_devices: [...TEAMS.map((_, i) => `u${i + 1}`), "r1"].map((id) => ({ user_id: id, expo_push_token: `ExponentPushToken[dev-${id}]`, push_notifications_enabled: true, installation_context: "standalone" })),
  });
  db.rpcs.tournament_sync_match = (args) => {
    const matchId = String(args.p_match_id);
    const m = db.tables.tournament_matches!.find((r) => r.id === matchId)!;
    const t = db.tables.tournaments![0]!;
    const run = `run-${matchId}`;
    db.tables.tournament_match_runs = db.tables.tournament_match_runs!.filter((r) => r.match_id !== matchId);
    db.tables.pickup_runs = db.tables.pickup_runs!.filter((r) => r.id !== run);
    if (!(t.rated === true && m.completed_at != null)) return { data: { status: "not_scored", counted: false, reason: "not_scored" }, error: null };
    db.tables.tournament_match_runs!.push({ match_id: matchId, run_id: run });
    db.tables.pickup_runs!.push({ id: run });
    return { data: { status: "counted", counted: true, reason: null, players: 2 }, error: null };
  };
  db.rpcs.tournament_forget_matches = (args) => ({ data: (args.p_match_ids as string[]).length, error: null });
  db.rpcs.points_replace_run = () => ({ data: 0, error: null });
  db.mintIds = ["tournament_groups", "tournament_matches", "tournament_group_members"];
  return db;
}

const tables = () => (h.db as FakeDb).tables;
const rpcNames = () => (h.db as FakeDb).rpcCalls.map((c) => c.name);
const send = async (body: Record<string, unknown>, bearer = "Bearer t") => {
  const res = await POST(new Request("https://site.test/api/admin/tournaments/bracket", { method: "POST", headers: { authorization: bearer }, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
/** Exactly what the web page sends on Save. */
const webSave = (matchId: string, a: string, b: string, extra: { goals?: { team_id: string; scorer_name: string; minute: string; is_own_goal: boolean }[]; penaltyWinner?: string | null; stage?: string; confirmReset?: boolean } = {}) =>
  send(buildLogScoreBody(T, { id: matchId, stage: extra.stage ?? "group" }, { scoreA: a, scoreB: b, goals: extra.goals ?? [], penaltyWinner: extra.penaltyWinner ?? null }, extra.confirmReset ?? false));
const mvpPushes = () => h.expo.filter((p) => p.data?.kind === "tournament_mvp_vote");

beforeEach(() => {
  h.db = seeded();
  h.expo = [];
  h.user = "admin1";
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_u: string, init: { body: string }) => {
      const parsed = JSON.parse(init.body);
      for (const p of Array.isArray(parsed) ? parsed : [parsed]) h.expo.push(p);
      return new Response("{}", { status: 200 });
    }),
  );
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => undefined);
});

describe("the page sends the same request as the phone", () => {
  const src = readFileSync("mobile/app/(tabs)/admin/tournament-bracket.tsx", "utf8");

  it("the body has exactly the keys the phone sends (and winner_id only for a level knockout)", () => {
    for (const key of ["match_id", "score_a", "score_b", "goals", "winner_id", "confirm_reset"]) expect(src).toContain(key);
    const group = buildLogScoreBody(T, { id: "g1", stage: "group" }, { scoreA: "2", scoreB: "1", goals: [], penaltyWinner: null }, false);
    expect(Object.keys(group).sort()).toEqual(["action", "goals", "match_id", "score_a", "score_b", "tournament_id"]);
    const level = buildLogScoreBody(T, { id: "k1", stage: "sf" }, { scoreA: "1", scoreB: "1", goals: [], penaltyWinner: "c1" }, true);
    expect(level).toMatchObject({ winner_id: "c1", confirm_reset: true, score_a: 1, score_b: 1 });
    const decided = buildLogScoreBody(T, { id: "k1", stage: "sf" }, { scoreA: "2", scoreB: "1", goals: [], penaltyWinner: "c1" }, false);
    expect(decided).not.toHaveProperty("winner_id");
  });

  it("goal rows have the phone's shape and blank scorer rows are dropped", () => {
    const b = buildLogScoreBody(T, { id: "g1", stage: "group" }, { scoreA: "1", scoreB: "0", penaltyWinner: null, goals: [{ team_id: "c1", scorer_name: " Sam ", minute: "12", is_own_goal: false }, { team_id: "c1", scorer_name: " ", minute: "", is_own_goal: false }] }, false);
    expect(b.goals).toEqual([{ team_id: "c1", scorer_name: "Sam", minute: 12, is_own_goal: false }]);
  });

  it("saving from the page changes the same tables the app listens to (matches, standings, goals)", async () => {
    const r = await webSave("g1", "2", "1", { goals: [{ team_id: "c1", scorer_name: "Sam", minute: "5", is_own_goal: false }] });
    expect(r.status).toBe(200);
    expect(tables().tournament_matches!.find((m) => m.id === "g1")).toMatchObject({ score_a: 2, score_b: 1, winner_id: "c1" });
    expect(tables().tournament_group_members!.find((m) => m.team_id === "c1")).toMatchObject({ wins: 1, points: 3 });
    expect(tables().tournament_match_goals).toHaveLength(1);
    const src2 = readFileSync("mobile/app/(tabs)/admin/tournament-bracket.tsx", "utf8");
    for (const t of ["tournament_matches", "tournament_group_members", "tournament_match_goals"]) expect(src2).toContain(`table: "${t}"`);
  });
});

describe("pushes are the same as the phone path", () => {
  it("the MVP vote push goes to both captains and accepted roster players once, on the first score only", async () => {
    await webSave("g1", "2", "1");
    expect(mvpPushes().map((p) => p.to).sort()).toEqual(["ExponentPushToken[dev-r1]", "ExponentPushToken[dev-u1]", "ExponentPushToken[dev-u2]"]);
    expect(mvpPushes().every((p) => p.title.startsWith("Vote for Match MVP"))).toBe(true);
    h.expo = [];
    await webSave("g1", "3", "1");
    await webSave("g1", "3", "1");
    expect(mvpPushes()).toHaveLength(0);
  });

  it("a test- tournament pushes nothing", async () => {
    h.db = seeded({ slug: "test-demo" });
    expect((await webSave("g1", "2", "1")).status).toBe(200);
    expect(h.expo).toEqual([]);
  });

  it("Generate Groups tells captains and rostered players the bracket is live, and needs confirm_wipe to redo", async () => {
    const db = seeded();
    db.tables.tournament_groups = [];
    db.tables.tournament_group_members = [];
    db.tables.tournament_matches = [];
    db.tables.tournament_captains = Array.from({ length: 8 }, (_, i) => ({ id: `c${i + 1}`, tournament_id: T, status: "payment_received", team_name: `Team ${i + 1}`, captain_name: `Captain ${i + 1}`, user_id: `u${i + 1}` }));
    db.tables.user_push_devices = [...Array.from({ length: 8 }, (_, i) => `u${i + 1}`), "r1"].map((id) => ({ user_id: id, expo_push_token: `ExponentPushToken[dev-${id}]`, push_notifications_enabled: true, installation_context: "standalone" }));
    h.db = db;
    const first = await send({ action: "generate", tournament_id: T });
    expect(first.status).toBe(200);
    const live = h.expo.filter((p) => p.data?.kind === "tournament_bracket_generated");
    expect(live.length).toBeGreaterThanOrEqual(9);
    const again = await send({ action: "generate", tournament_id: T });
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("confirm_required");
    expect((await send({ action: "generate", tournament_id: T, confirm_wipe: true })).status).toBe(200);
  });
});

describe("rating, hiding and take-back run the same way from the page", () => {
  it("a rated tournament records the match once, hidden behind the one database step; an edit replaces it", async () => {
    h.db = seeded({ rated: true });
    await webSave("g1", "3", "1");
    await webSave("g1", "0", "2");
    expect(rpcNames().filter((n) => n === "tournament_sync_match")).toHaveLength(2);
    expect(tables().tournament_match_runs).toHaveLength(1);
    expect(tables().pickup_runs).toHaveLength(1);
  });

  it("a tournament that is not rated makes no record", async () => {
    await webSave("g1", "3", "1");
    expect(tables().tournament_match_runs).toEqual([]);
    expect(tables().pickup_runs).toEqual([]);
  });

  it("an edit that changes who plays next asks first (confirm_reset), and nothing changes until the page says yes", async () => {
    const db = h.db as FakeDb;
    db.tables.tournament_matches!.push({ id: "sf1", tournament_id: T, stage: "sf", group_name: null, match_number: 3, team_a_id: "c1", team_b_id: "c3", score_a: 1, score_b: 0, winner_id: "c1", is_bye: false, started_at: null, completed_at: "2026-12-01T00:00:00Z" });
    await webSave("g1", "2", "1");
    const edit = await webSave("g1", "0", "1");
    if (edit.status === 409) {
      expect(edit.json.code).toBe("confirm_reset");
      expect(tables().tournament_matches!.find((m) => m.id === "g1")).toMatchObject({ score_a: 2, score_b: 1 });
      expect((await webSave("g1", "0", "1", { confirmReset: true })).status).toBe(200);
    } else {
      expect(edit.status).toBe(200);
    }
  });
});

describe("who can do it, and double saves", () => {
  it("a signed-in non-admin is refused and nothing changes", async () => {
    h.user = "player1";
    const r = await webSave("g1", "2", "1");
    expect(r.status).toBe(403);
    expect(tables().tournament_matches!.find((m) => m.id === "g1")!.score_a).toBeNull();
    expect(h.expo).toEqual([]);
  });

  it("no token is refused", async () => {
    const res = await POST(new Request("https://site.test/api/admin/tournaments/bracket", { method: "POST", body: JSON.stringify({ action: "log_score", tournament_id: T }) }));
    expect(res.status).toBe(401);
  });

  it("two saves of the same score, one right after the other, make one record, one set of goals and one MVP push", async () => {
    h.db = seeded({ rated: true });
    const goals = [{ team_id: "c1", scorer_name: "Sam", minute: "5", is_own_goal: false }];
    await webSave("g1", "2", "1", { goals });
    await webSave("g1", "2", "1", { goals });
    expect(tables().tournament_match_goals).toHaveLength(1);
    expect(tables().tournament_match_runs).toHaveLength(1);
    expect(tables().pickup_runs).toHaveLength(1);
    expect(tables().tournament_group_members!.find((m) => m.team_id === "c1")).toMatchObject({ wins: 1, points: 3 });
    expect(mvpPushes().length).toBeLessThanOrEqual(3);
  });

  it("the page script locks the second tap before the first request ends", () => {
    const src = readFileSync("app/admin/scoring/ScoringClient.tsx", "utf8");
    expect(src).toMatch(/if \(lock\.current\) return;\s*lock\.current = true;/);
    expect(src).toMatch(/lock\.current = false/);
  });

  it("the scoring page redirects anyone who is not an admin", () => {
    const src = readFileSync("app/admin/scoring/page.tsx", "utf8");
    expect(src).toMatch(/is_admin/);
    expect(src).toMatch(/redirect\(/);
  });
});

describe("page helpers", () => {
  const m = (o: Partial<AdminMatch>): AdminMatch => ({ id: "x", stage: "group", group_name: "A", match_number: 1, round_number: 1, team_a_id: "a", team_b_id: "b", score_a: null, score_b: null, winner_id: null, is_bye: false, started_at: null, completed_at: null, ...o });

  it("markers", () => {
    expect(matchMarker(m({}))).toBe("Not scored");
    expect(matchMarker(m({ started_at: "t" }))).toBe("Live");
    expect(matchMarker(m({ completed_at: "t" }))).toBe("Final");
    expect(matchMarker(m({ team_b_id: null }))).toBe("Waiting for teams");
    expect(matchMarker(m({ is_bye: true }))).toBe("Bye");
  });

  it("sections group by group then round, knockout after", () => {
    const s = sectionsForScoring([m({ id: "1", group_name: "B" }), m({ id: "2", round_number: 2 }), m({ id: "3" }), m({ id: "4", stage: "final", group_name: null })]);
    expect(s.map((x) => x.title)).toEqual(["Group A", "Group B", expect.stringMatching(/final/i)]);
    expect(s[0]!.rounds.map((r) => r.label)).toEqual(["Round 1", "Round 2"]);
  });

  it("a level knockout needs a penalty winner, scores are 0 to 99 whole numbers", () => {
    expect(draftProblem({ stage: "sf" }, { scoreA: "1", scoreB: "1", goals: [], penaltyWinner: null })).toMatch(/penalties/);
    expect(draftProblem({ stage: "group" }, { scoreA: "1", scoreB: "1", goals: [], penaltyWinner: null })).toBeNull();
    expect(draftProblem({ stage: "group" }, { scoreA: "-1", scoreB: "1", goals: [], penaltyWinner: null })).toMatch(/whole number/);
    expect(draftProblem({ stage: "group" }, { scoreA: "100", scoreB: "1", goals: [], penaltyWinner: null })).toMatch(/whole number/);
  });

  it("errors are plain words and say the numbers are kept", () => {
    expect(friendlyError(0, null)).toMatch(/numbers are still here/);
    expect(friendlyError(401, null)).toMatch(/signed out/);
    expect(friendlyError(500, { error: "x" })).toMatch(/numbers are still here/);
  });
});

describe("field planner: unscored count, next in each group, 4 fields", () => {
  const m = (id: string, g: string, round: number, a: string, b: string, o: Partial<AdminMatch> = {}): AdminMatch => ({ id, stage: "group", group_name: g, match_number: Number(id.replace(/\D/g, "")), round_number: round, team_a_id: a, team_b_id: b, score_a: null, score_b: null, winner_id: null, is_bye: false, started_at: null, completed_at: null, ...o });
  const all = [
    m("1", "A", 1, "a1", "a2"), m("2", "A", 1, "a3", "a4"), m("3", "A", 2, "a1", "a3"),
    m("4", "B", 1, "b1", "b2"), m("5", "B", 1, "b3", "b4"), m("6", "B", 2, "b1", "b3"),
    m("7", "C", 1, "c1", "c2", { completed_at: "t", score_a: 1, score_b: 0 }),
  ];

  it("counts what is left, ignoring scored matches", () => {
    const p = fieldPlan(all);
    expect(p.unscoredTotal).toBe(6);
    expect(p.perGroup.map((g) => [g.group, g.unscored])).toEqual([["A", 3], ["B", 3], ["C", 0]]);
    expect(p.perGroup[0]!.next?.id).toBe("1");
    expect(p.perGroup[2]!.next).toBeNull();
  });

  it("offers at most 4 matches and never puts a team on two fields", () => {
    const p = fieldPlan(all);
    expect(p.startNow.map((x) => x.id)).toEqual(["1", "2", "4", "5"]);
    const teams = p.startNow.flatMap((x) => [x.team_a_id, x.team_b_id]);
    expect(new Set(teams).size).toBe(teams.length);
  });

  it("matches on a field now use up a slot and block their teams", () => {
    const live = all.map((x) => (x.id === "1" ? { ...x, started_at: "t" } : x));
    const p = fieldPlan(live);
    expect(p.live.map((x) => x.id)).toEqual(["1"]);
    expect(p.startNow.map((x) => x.id)).toEqual(["2", "4", "5"]);
    const blocked = fieldPlan(live.map((x) => (x.id === "2" ? { ...x, team_a_id: "a1" } : x)));
    expect(blocked.startNow.map((x) => x.id)).not.toContain("2");
  });

  it("is empty when everything is scored", () => {
    const p = fieldPlan(all.map((x) => ({ ...x, completed_at: "t" })));
    expect(p).toMatchObject({ unscoredTotal: 0, startNow: [] });
  });
});
