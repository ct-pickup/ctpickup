import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";

const h = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return { getSupabaseAdmin: () => ({ ...fakeClient(h.db as never), auth: { getUser: async () => ({ data: { user: { id: "admin1" } }, error: null }) } }) };
});
import { POST } from "../../app/api/admin/tournaments/bracket/route";

/** Found by the dress rehearsal: Generate Knockout used to build a bracket from 0 point tables before any group match was scored. */
const T = "t1";
const member = (id: string, group: string, team: string) => ({ id, group_id: group, tournament_id: T, team_id: team, wins: 0, draws: 0, losses: 0, goals_for: 0, goals_against: 0, goal_difference: 0, points: 0 });
const m = (id: string, a: string, b: string, done: boolean) => ({ id, tournament_id: T, stage: "group", group_name: a < "c" ? "A" : "B", match_number: 1, team_a_id: a, team_b_id: b, score_a: done ? 1 : null, score_b: done ? 0 : null, winner_id: null, is_bye: false, completed_at: done ? "2026-12-01T10:00:00Z" : null });
const seeded = (done: [boolean, boolean]): FakeDb => {
  const db = makeDb({
    profiles: [{ id: "admin1", is_admin: true }],
    tournaments: [{ id: T, slug: "cup", title: "Cup", is_active: true }],
    tournament_groups: [{ id: "gA", tournament_id: T, group_name: "A" }, { id: "gB", tournament_id: T, group_name: "B" }],
    tournament_group_members: [member("1", "gA", "a1"), member("2", "gA", "a2"), member("3", "gB", "b1"), member("4", "gB", "b2")].map((x, i) => ({ ...x, id: `mem${i}` })),
    tournament_matches: [m("g1", "a1", "a2", done[0]), m("g2", "b1", "b2", done[1])],
    tournament_match_goals: [],
  });
  db.rpcs.tournament_forget_matches = (a) => ({ data: (a.p_match_ids as string[]).length, error: null });
  db.mintIds = ["tournament_matches"];
  return db;
};
const go = async () => {
  const res = await POST(new Request("https://x.test/api/admin/tournaments/bracket", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ action: "generate_knockout", tournament_id: T }) }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
beforeEach(() => {
  for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
});

describe("Generate Knockout needs every group match scored", () => {
  it("refuses with a plain sentence and the count, and creates nothing", async () => {
    h.db = seeded([true, false]);
    const r = await go();
    expect(r.status).toBe(400);
    expect(r.json.code).toBe("group_matches_unscored");
    expect(r.json.error).toBe("Score every group match first. 1 match still has no score.");
    expect((h.db as FakeDb).tables.tournament_matches!.filter((x) => x.stage !== "group")).toEqual([]);
  });

  it("with nothing scored it says how many", async () => {
    h.db = seeded([false, false]);
    expect((await go()).json.error).toBe("Score every group match first. 2 matches still have no score.");
  });

  it("works once everything is scored", async () => {
    h.db = seeded([true, true]);
    expect((await go()).status).toBe(200);
    expect((h.db as FakeDb).tables.tournament_matches!.some((x) => x.stage === "sf")).toBe(true);
  });
});
