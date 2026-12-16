/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeDb, type FakeDb } from "../helpers/fakeSupabase";
import { eligibilityFor } from "@/lib/ratings/eligibility";
import { WARN_RELIABILITY, WARN_VERIFY, WARN_VERIFY_AND_RELIABILITY, ratingWarning } from "@/lib/ratings/ratingWarning";
import { VERIFY_MESSAGES, VERIFY_URL, VERIFY_VALUE, createVerifier, verifyPrompt, type VerifyState } from "@/lib/ratings/verifyFlow";
import type { SendResult } from "@/lib/ratings/rowSave";

const h = vi.hoisted(() => ({ db: null as unknown, user: "admin1" }));
vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return { getSupabaseAdmin: () => fakeClient(h.db as never) };
});
vi.mock("@/lib/supabase/service", async () => {
  const { fakeClient } = await import("../helpers/fakeSupabase");
  return {
    supabaseService: () => ({ ...fakeClient(h.db as never), auth: { getUser: async (t: string) => (t ? { data: { user: { id: h.user } }, error: null } : { data: { user: null }, error: { message: "no" } }) } }),
    trySupabaseService: () => null,
  };
});
import { POST as tierPost } from "../../app/api/admin/tier/route";

/** A fake page: records what was sent and every state the Verify box passed through. */
function page(reply: (id: string) => SendResult | Promise<SendResult> = () => ({ status: 200, json: { ok: true } })) {
  const sent: string[] = [];
  const verified: Array<[string, string | null]> = [];
  const seen: Array<VerifyState["status"] | "closed"> = [];
  const v = createVerifier({
    send: async (id) => {
      sent.push(id);
      return reply(id);
    },
    onStates: (s) => seen.push(s.a?.status ?? "closed"),
    onVerified: (id, note) => verified.push([id, note]),
  });
  return { v, sent, verified, seen };
}

describe("the confirmation", () => {
  it("asks in plain words, with the player's First L. name", () => {
    expect(verifyPrompt("Sam R.")).toBe("Verify Sam R.? This gives them the public Verified badge and lets their rating go above 3.0 stars.");
  });
  it("tapping Verify only opens the question: nothing is sent", () => {
    const p = page();
    p.v.ask("a");
    expect(p.sent).toEqual([]);
    expect(p.v.states().a).toEqual({ status: "confirming" });
    expect(p.verified).toEqual([]);
  });
  it("Cancel closes it and nothing is sent", async () => {
    const p = page();
    p.v.ask("a");
    p.v.cancel("a");
    await p.v.confirm("a"); // the question is closed, so a stray confirm does nothing
    expect(p.sent).toEqual([]);
    expect(p.v.states().a).toBeUndefined();
  });
  it("confirm without asking first sends nothing", async () => {
    const p = page();
    await p.v.confirm("a");
    expect(p.sent).toEqual([]);
  });
  it("confirm sends once to the existing tier route with document, and only then is the player verified", async () => {
    const calls: unknown[] = [];
    const p = page();
    p.v.ask("a");
    expect(p.verified).toEqual([]);
    await Promise.all([p.v.confirm("a"), p.v.confirm("a")]); // a double tap
    expect(p.sent).toEqual(["a"]);
    expect(p.verified).toEqual([["a", null]]);
    expect(p.seen).toEqual(["confirming", "verifying", "closed"]);
    expect(VERIFY_URL).toBe("/api/admin/tier");
    expect(VERIFY_VALUE).toBe("document");
    void calls;
  });
  const failures: Array<[string, SendResult, RegExp]> = [
    ["network error", { status: 0, json: null }, /No connection, so this player was not verified/],
    ["non-admin", { status: 403, json: { error: "Forbidden" } }, /not allowed to verify players/],
    ["signed out", { status: 401, json: { error: "Unauthorized" } }, /not allowed to verify players/],
    ["server error", { status: 500, json: { error: "Internal server error" } }, /did not work, so this player was not verified/],
    ["a 200 that is not ok", { status: 200, json: { error: "x" } }, /did not work/],
    ["a 200 with no body", { status: 200, json: null }, /did not work/],
  ];
  for (const [name, reply, msg] of failures) {
    it(`${name}: shows a plain sentence, is never shown as verified, and can be tried again`, async () => {
      const p = page(() => reply);
      p.v.ask("a");
      await p.v.confirm("a");
      expect(p.verified).toEqual([]);
      expect(p.v.states().a?.status).toBe("error");
      expect(p.v.states().a?.message).toMatch(msg);
      expect(p.v.states().a?.message).not.toMatch(/\b(403|401|500|forbidden|unauthorized)\b/i);
      p.v.ask("a"); // Verify again
      expect(p.v.states().a).toEqual({ status: "confirming" });
    });
  }
  it("a request that throws is a network error", async () => {
    const p = page(() => {
      throw new Error("boom");
    });
    p.v.ask("a");
    await p.v.confirm("a");
    expect(p.v.states().a?.message).toBe(VERIFY_MESSAGES.noConnection);
    expect(p.verified).toEqual([]);
  });
  it("if the history line failed, the player is verified and the page says so", async () => {
    const p = page(() => ({ status: 200, json: { ok: true, audit: false } }));
    p.v.ask("a");
    await p.v.confirm("a");
    expect(p.verified).toEqual([["a", VERIFY_MESSAGES.auditMissing]]);
  });
});

describe("the warning", () => {
  const e = (verification: string, reliability: number) => eligibilityFor(verification, reliability);
  const w = (rating: number | null, verification: string, reliability = 92) => ratingWarning({ rating, ...e(verification, reliability) });
  it("an unverified player above 3.0 stars gets the verify note", () => {
    expect(w(3.5, "self")).toBe(WARN_VERIFY);
    expect(w(4, "self")).toBe(WARN_VERIFY);
    expect(w(5, "self")).toBe(WARN_VERIFY);
    expect(WARN_VERIFY).toBe("This may drop after their next rated game. Verify them to keep it.");
  });
  it("no note at or below 3.0 stars (a rating of 3.24 is still the 3 star level), for unrated players, or for a verified player with a reachable rating", () => {
    for (const r of [0.5, 2, 3, 3.24]) expect(w(r, "self")).toBeNull();
    expect(w(null, "self")).toBeNull();
    for (const r of [3.5, 4, 4.24]) expect(w(r, "document")).toBeNull();
    expect(w(4.5, "document", 90)).toBeNull();
    expect(w(5, "vouched", 85)).toBeNull();
  });
  it("a verified player under 85 reliability at 4.5 or more gets the reliability note, which does not promise Verify will fix it", () => {
    for (const r of [4.5, 4.74, 5]) {
      const text = w(r, "document", 70)!;
      expect(text).toBe(WARN_RELIABILITY);
      expect(text).toMatch(/4\.5 and 5\.0 levels also need high reliability/);
      expect(text).not.toMatch(/Verify them/);
    }
    expect(w(4, "document", 70)).toBeNull();
  });
  it("an unverified player with low reliability at 4.5 or more gets both notes, still without promising Verify fixes the reliability part", () => {
    expect(w(4.5, "self", 70)).toBe(WARN_VERIFY_AND_RELIABILITY);
    expect(WARN_VERIFY_AND_RELIABILITY).toMatch(/Verify them to keep it\. The 4\.5 and 5\.0 levels also need high reliability, which verifying does not change/);
    expect(w(4, "self", 70)).toBe(WARN_VERIFY); // 4.0 only needs verification
  });
  it("eligibility: verified means anything but self, and a player with no row is unverified", () => {
    expect(eligibilityFor("self", 92)).toEqual({ verified: false, star_cap: 3, star_cap_if_verified: 5 });
    for (const v of ["document", "vouched", "instagram"]) expect(eligibilityFor(v, 92).verified).toBe(true);
    expect(eligibilityFor(null, null)).toMatchObject({ verified: false, star_cap: 3 });
    expect(eligibilityFor("document", 70)).toEqual({ verified: true, star_cap: 4, star_cap_if_verified: 4 });
  });
});

describe("the row shows the right controls", () => {
  const src = readFileSync(new URL("../../app/admin/ratings/RatingRow.tsx", import.meta.url), "utf8");
  it("shows a Verified tag for verified players, and the Verify button only for unverified ones, next to Save", () => {
    expect(src).toMatch(/props\.verified \? <span[^>]*>Verified<\/span> : null/);
    expect(src).toMatch(/!props\.verified \? \(\s*<button[\s\S]*?onClick=\{props\.onVerifyAsk\}[\s\S]*?min-h-\[48px\][\s\S]*?Verify\s*<\/button>/);
    expect(src.indexOf("onClick={props.onSave}")).toBeLessThan(src.indexOf("onClick={props.onVerifyAsk}"));
  });
  it("the confirmation has Cancel and Verify, errors are red, the warning is a yellow note", () => {
    expect(src).toMatch(/verifyPrompt\(name\)/);
    expect(src).toMatch(/onClick=\{props\.onVerifyCancel\}[\s\S]*?Cancel/);
    expect(src).toMatch(/onClick=\{props\.onVerifyConfirm\}/);
    expect(src).toMatch(/verifyState\.message\}<\/p>/);
    expect(src).toMatch(/text-coral-text/);
    expect(src).toMatch(/props\.warning \? <p role="status"[^>]*border-warning/);
  });
  it("both tabs wire the verifier, compute the warning from the current rating, and send the same save props as before", () => {
    for (const f of ["RatingsClient.tsx", "AllPlayersPanel.tsx"]) {
      const t = readFileSync(new URL(`../../app/admin/ratings/${f}`, import.meta.url), "utf8");
      expect(t).toMatch(/useVerifier/);
      expect(t).toMatch(/warning=\{ratingWarning\(p\)\}/);
      expect(t).toMatch(/onVerifyConfirm=\{\(\) => void verifier\.confirm\(p\.user_id\)\}/);
      expect(t).toMatch(/onSave=\{\(\) => void saver\.button/);
      expect(t).toMatch(/onBlur=\{\(\) => void saver\.blur/);
      expect(t).toMatch(/onUndo=\{\(prev\) => void saver\.undo/);
    }
  });
});

describe("the existing tier route (the only verify path)", () => {
  const seeded = (): FakeDb =>
    makeDb({
      profiles: [{ id: "admin1", is_admin: true }, { id: "p1", is_admin: false }, { id: "p2", is_admin: false }],
      player_ratings: [{ user_id: "p2", score: 87, star_rating: 4, verification: "self", reliability: 92 }],
      admin_audit_log: [],
    });
  const call = (body: unknown, auth = "Bearer t") => tierPost(new Request("https://x.test/api/admin/tier", { method: "POST", headers: { authorization: auth }, body: JSON.stringify(body) })).then(async (r) => ({ status: r.status, json: (await r.json()) as Record<string, any> }));
  const lines = () => (h.db as FakeDb).tables.admin_audit_log!.filter((r) => r.action === "admin_set_verification");
  beforeEach(() => {
    h.db = seeded();
    h.user = "admin1";
    for (const k of ["log", "warn", "error"] as const) vi.spyOn(console, k).mockImplementation(() => undefined);
  });
  it("writes one line with who, player, old value and new value, and answers { ok: true } as before", async () => {
    const r = await call({ user_id: "p2", verification: "document" });
    expect(r).toEqual({ status: 200, json: { ok: true } });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toMatchObject({ actor_id: "admin1", detail: { user_id: "p2", old_verification: "self", new_verification: "document" } });
    expect(typeof (lines()[0]!.detail as any).at).toBe("string");
    expect((h.db as FakeDb).tables.player_ratings![0]).toMatchObject({ verification: "document", score: 87, star_rating: 4 });
  });
  it("a player with no rating row yet is verified from 'self'", async () => {
    await call({ user_id: "p1", verification: "vouched" });
    expect(lines()[0]).toMatchObject({ detail: { user_id: "p1", old_verification: "self", new_verification: "vouched" } });
  });
  it("a tier-only change (what the mobile screen sends for a tier) writes no verification line", async () => {
    const r = await call({ user_id: "p2", tier: "gold" });
    expect(r).toEqual({ status: 200, json: { ok: true } });
    expect(lines()).toEqual([]);
  });
  it("if the history line cannot be written the change stands and the answer says so", async () => {
    (h.db as FakeDb).failTables.admin_audit_log = "down";
    const r = await call({ user_id: "p2", verification: "document" });
    expect(r).toEqual({ status: 200, json: { ok: true, audit: false } });
    expect((h.db as FakeDb).tables.player_ratings![0]!.verification).toBe("document");
  });
  it("a non-admin and a signed-out caller are refused and nothing changes", async () => {
    h.user = "p1";
    expect((await call({ user_id: "p2", verification: "document" })).status).toBe(403);
    expect((await call({ user_id: "p2", verification: "document" }, "")).status).toBe(401);
    expect(lines()).toEqual([]);
    expect((h.db as FakeDb).tables.player_ratings![0]!.verification).toBe("self");
  });
  it("only the three values the route already allows are accepted", async () => {
    expect((await call({ user_id: "p2", verification: "gold-star" })).status).toBe(400);
    expect(lines()).toEqual([]);
  });
});
