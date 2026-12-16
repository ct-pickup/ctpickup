/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";
import { ELITE_RELIABILITY, canMarkElite, eligibilityFor, elitePrompt } from "@/lib/ratings/eligibility";
import { createRowSaver, type SendExtra, type SendResult } from "@/lib/ratings/rowSave";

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
      from: (t: string) => {
        if (t === "player_cards") {
          db.tables.player_cards = (db.tables.player_ratings ?? []).map((r) => ({ user_id: r.user_id, rating_exact: exactForScore(Number(r.score), Number(r.star_rating)), rated_games: 3 }));
        }
        return c.from(t);
      },
      auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) },
    };
  };
  return { getSupabaseAdmin: make };
});
vi.mock("@/lib/supabase/service", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return {
    supabaseService: () => ({ ...fakeClient(h.db as never), auth: { getUser: async (t: string) => (t ? { data: { user: { id: h.user } }, error: null } : { data: { user: null }, error: { message: "no" } }) } }),
    trySupabaseService: () => null,
  };
});
import { POST } from "../../app/api/admin/ratings/route";

describe("who gets the Known elite tick", () => {
  it("only verified players whose reliability is below 85 (nothing to raise otherwise)", () => {
    expect(canMarkElite(eligibilityFor("document", 70))).toBe(true);
    expect(canMarkElite(eligibilityFor("vouched", 84.99))).toBe(true);
    expect(canMarkElite(eligibilityFor("document", 85))).toBe(false);
    expect(canMarkElite(eligibilityFor("document", 92))).toBe(false);
    expect(canMarkElite(eligibilityFor("self", 70))).toBe(false); // unverified: verify first
    expect(canMarkElite(eligibilityFor("self", 92))).toBe(false);
  });
  it("the confirmation says what changes, in plain words", () => {
    const t = elitePrompt("Sam R.");
    expect(t).toMatch(/^Mark Sam R\. as a known elite player\?/);
    expect(t).toMatch(/show-up reliability to 85/);
    expect(t).toMatch(/never lowers it if it is already higher/);
    expect(t).toMatch(/public reliability ring/);
    expect(ELITE_RELIABILITY).toBe(85);
  });
});

function page(reply: (rating: number, extra?: SendExtra) => SendResult = (rating) => ({ status: 200, json: { ok: true, rating, previous: 4, reliability_raised: true } })) {
  const sent: Array<[string, number, SendExtra | undefined]> = [];
  const saved: Array<[string, number, boolean | undefined]> = [];
  const ticks: string[][] = [];
  const saver = createRowSaver({
    send: async (id, rating, extra) => {
      sent.push([id, rating, extra]);
      return reply(rating, extra);
    },
    current: () => 4,
    onRows: () => undefined,
    onElite: (ids) => ticks.push([...ids]),
    onSaved: (id, rating, extra) => saved.push([id, rating, extra?.reliabilityRaised]),
    focusNext: () => undefined,
  });
  return { saver, sent, saved, ticks };
}
const status = (p: ReturnType<typeof page>) => p.saver.rows().a?.status;

describe("the tick and the confirmation box", () => {
  it("with the tick on, Save only opens the box: nothing is sent until the admin confirms", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "5");
    await p.saver.button("a");
    expect(p.sent).toEqual([]);
    expect(status(p)).toBe("confirming");
    await p.saver.confirmElite("a");
    expect(p.sent).toEqual([["a", 5, { knownElite: true }]]);
    expect(status(p)).toBe("saved");
    expect(p.saved).toEqual([["a", 5, true]]);
    expect(p.ticks[p.ticks.length - 1]).toEqual([]); // the tick clears after a good save
  });
  it("Enter does the same as Save, and Cancel sends nothing and keeps the number and the tick", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "4,5");
    await p.saver.enter("a");
    expect(status(p)).toBe("confirming");
    p.saver.cancelElite("a");
    expect(p.sent).toEqual([]);
    expect(p.saver.rows().a).toMatchObject({ status: "idle", text: "4,5" });
    expect(p.saver.isElite("a")).toBe(true);
  });
  it("a confirm without the box open sends nothing", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "5");
    await p.saver.confirmElite("a");
    expect(p.sent).toEqual([]);
  });
  it("tapping away never saves a ticked row (it needs Save and the box)", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "5");
    await p.saver.blur("a");
    expect(p.sent).toEqual([]);
    expect(status(p)).toBe("idle");
  });
  it("unticking closes an open box", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "5");
    await p.saver.button("a");
    p.saver.setElite("a", false);
    expect(status(p)).toBe("idle");
    expect(p.sent).toEqual([]);
  });
  it("a number that is not a rating shows the usual sentence instead of the box", async () => {
    const p = page();
    p.saver.setElite("a", true);
    p.saver.edit("a", "9");
    await p.saver.button("a");
    expect(status(p)).toBe("error");
    expect(p.sent).toEqual([]);
  });
  it("without the tick everything works exactly as before and sends no elite flag", async () => {
    const p = page((rating) => ({ status: 200, json: { ok: true, rating, previous: 4 } }));
    p.saver.edit("a", "4.5");
    await p.saver.button("a");
    expect(p.sent).toEqual([["a", 4.5, undefined]]);
    expect(p.saved).toEqual([["a", 4.5, false]]);
  });
  it("Undo never carries the elite flag", async () => {
    const p = page();
    p.saver.setElite("a", true);
    await p.saver.undo("a", 4);
    expect(p.sent).toEqual([["a", 4, undefined]]);
  });
  it("a failed elite save shows the error, is not saved, and keeps the tick", async () => {
    const p = page(() => ({ status: 400, json: { error: "Verify this player first. Only verified players can be marked as known elite." } }));
    p.saver.setElite("a", true);
    p.saver.edit("a", "5");
    await p.saver.button("a");
    await p.saver.confirmElite("a");
    expect(status(p)).toBe("error");
    expect(p.saver.rows().a!.message).toMatch(/^Verify this player first/);
    expect(p.saved).toEqual([]);
    expect(p.saver.isElite("a")).toBe(true);
  });
  it("the row component has the tick and the box", () => {
    const src = readFileSync(new URL("../../app/admin/ratings/RatingRow.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/props\.canElite \? \(/);
    expect(src).toMatch(/Known elite player \(sets reliability to 85 when you save\)/);
    expect(src).toMatch(/elitePrompt\(name\)/);
    expect(src).toMatch(/onClick=\{props\.onEliteConfirm\}/);
    for (const f of ["RatingsClient.tsx", "AllPlayersPanel.tsx"]) {
      const t = readFileSync(new URL(`../../app/admin/ratings/${f}`, import.meta.url), "utf8");
      expect(t).toMatch(/canElite=\{canMarkElite\(p\)\}/);
      expect(t).toMatch(/onEliteConfirm=\{\(\) => void saver\.confirmElite\(p\.user_id\)\}/);
    }
  });
});

describe("the route", () => {
  const seeded = (): FakeDb =>
    makeDb({
      profiles: [{ id: "admin1", is_admin: true }, { id: "v70", first_name: "Vic", last_name: "Seventy" }, { id: "v97", first_name: "Val", last_name: "High" }, { id: "v85", first_name: "Eli", last_name: "Exact" }, { id: "u70", first_name: "Una", last_name: "Verified" }],
      player_ratings: [
        { user_id: "v70", score: 80, star_rating: 3.5, verification: "document", reliability: 70, star_provisional: false },
        { user_id: "v97", score: 80, star_rating: 3.5, verification: "document", reliability: 97, star_provisional: false },
        { user_id: "v85", score: 80, star_rating: 3.5, verification: "vouched", reliability: 85, star_provisional: false },
        { user_id: "u70", score: 80, star_rating: 3, verification: "self", reliability: 70, star_provisional: false },
      ],
      admin_audit_log: [],
      star_bands: [],
      rating_events: [],
      pickup_runs: [],
    });
  const post = (body: unknown, auth = "Bearer t") => POST(new Request("https://x.test/api/admin/ratings", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) })).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, any> }));
  const rel = (id: string) => (h.db as FakeDb).tables.player_ratings!.find((r) => r.user_id === id)!.reliability;
  const lines = (action: string) => (h.db as FakeDb).tables.admin_audit_log!.filter((r) => r.action === action);
  beforeEach(() => {
    h.db = seeded();
    h.user = "admin1";
    for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  });

  it("raises 70 to 85 (not above), with the rating, and writes a reliability line: who, player, old and new", async () => {
    const r = await post({ user_id: "v70", rating: 5, known_elite: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, changed: true, rating: 5, reliability_raised: true });
    expect(r.json.note).toMatch(/Reliability set to 85\./);
    expect(rel("v70")).toBe(85);
    expect(lines("admin_set_reliability")).toHaveLength(1);
    expect(lines("admin_set_reliability")[0]).toMatchObject({ actor_id: "admin1", detail: { user_id: "v70", old_reliability: 70, new_reliability: 85, reason: "known_elite" } });
    expect(typeof (lines("admin_set_reliability")[0]!.detail as any).at).toBe("string");
    expect(lines("admin_set_rating")).toHaveLength(1);
  });
  it("never lowers: 97 stays 97 and 85 stays 85, with no reliability line", async () => {
    for (const id of ["v97", "v85"]) {
      const before = rel(id);
      const r = await post({ user_id: id, rating: 5, known_elite: true });
      expect(r.json).toMatchObject({ ok: true, reliability_raised: false });
      expect(rel(id)).toBe(before);
    }
    expect(lines("admin_set_reliability")).toEqual([]);
  });
  it("the same rating again with the tick still raises the reliability and writes only the reliability line", async () => {
    await post({ user_id: "v70", rating: 4 });
    const ratingLines = lines("admin_set_rating").length;
    const r = await post({ user_id: "v70", rating: 4, known_elite: true });
    expect(r.json).toMatchObject({ ok: true, changed: false, reliability_raised: true });
    expect(rel("v70")).toBe(85);
    expect(lines("admin_set_rating")).toHaveLength(ratingLines);
    expect(lines("admin_set_reliability")).toHaveLength(1);
  });
  it("an unverified player is refused and nothing changes", async () => {
    const r = await post({ user_id: "u70", rating: 5, known_elite: true });
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("Verify this player first. Only verified players can be marked as known elite.");
    expect(rel("u70")).toBe(70);
    expect(lines("admin_set_reliability")).toEqual([]);
    expect(lines("admin_set_rating")).toEqual([]);
  });
  it("without the tick reliability is never touched", async () => {
    await post({ user_id: "v70", rating: 5 });
    expect(rel("v70")).toBe(70);
  });
  it("a non-admin and a signed-out caller are refused, even with the tick", async () => {
    h.user = "v70";
    expect((await post({ user_id: "v70", rating: 5, known_elite: true })).status).toBe(403);
    expect((await post({ user_id: "v70", rating: 5, known_elite: true }, "")).status).toBe(401);
    expect(rel("v70")).toBe(70);
  });
  it("if the reliability history line cannot be written it says so loudly", async () => {
    (h.db as FakeDb).failTables.admin_audit_log = "down";
    const r = await post({ user_id: "v70", rating: 5, known_elite: true });
    expect(r.status).toBe(500);
    expect(r.json.error).toMatch(/history line could not be written/);
  });
  it("the answer never carries a reliability number or a raw score", async () => {
    const r = await post({ user_id: "v70", rating: 5, known_elite: true });
    expect(JSON.stringify(r.json)).not.toMatch(/"score"|"reliability"|"old_reliability"|85\b(?!\.)/);
    expect(Object.keys(r.json).sort()).toEqual(["changed", "note", "ok", "previous", "rating", "reliability_raised"]);
  });
});
