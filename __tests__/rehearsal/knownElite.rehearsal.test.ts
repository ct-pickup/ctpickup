import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack } from "./stack";
import { call, resetWorld } from "./day";
import { ADMIN as WORLD_ADMIN, captain, rostered, sync, world } from "../sql/tournamentWorld";

/**
 * "Known elite player" on the admin Ratings page, with the REAL route, the real star trigger and the real apply_result_rating,
 * in the scratch Postgres behind a real PostgREST (see stack.ts).
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin Ratings: Known elite player (real Postgres)", () => {
  let ratings: typeof import("@/app/api/admin/ratings/route");
  const rate = (as: string | null, user: string, value: unknown, elite?: boolean) =>
    call(ratings.POST, "POST", "/api/admin/ratings", { as, body: { user_id: user, rating: value, ...(elite === undefined ? {} : { known_elite: elite }) } });
  const row = (id: string) => psql(`select verification || '|' || star_rating || '|' || reliability from public.player_ratings where user_id = '${id}'`)[0]!;
  const shown = (id: string) => Number(psql(`select rating_exact from public.player_cards where user_id = '${id}'`)[0]);
  const relLines = (id: string) => psql(`select actor_id || '|' || (detail->>'old_reliability') || '|' || (detail->>'new_reliability') from public.admin_audit_log where action = 'admin_set_reliability' and detail->>'user_id' = '${id}' order by created_at, id::text`);
  const setup = (reliability: Record<string, number>, verified: string[]) => {
    resetWorld();
    psql(world({ sizes: [5, 5], matches: [{ n: 1, sa: 2, sb: 0, winner: 0 }], score: 50, sessions: 12 }));
    for (const [id, r] of Object.entries(reliability)) psql(`update public.player_ratings set reliability = ${r} where user_id = '${id}'`);
    for (const id of verified) psql(`update public.player_ratings set verification = 'document' where user_id = '${id}'`);
  };

  beforeAll(async () => {
    await startStack();
    ratings = await import("@/app/api/admin/ratings/route");
  }, 120000);
  afterAll(stopStack);

  it("a hand-rated 5.0 with reliability raised to 85 stays 5.0 after a real rated game; the same player without it drops to 4.0", async () => {
    const elite = captain(0);
    const control = rostered(0, 0);
    setup({ [elite]: 70, [control]: 70 }, [elite, control]);

    const a = await rate(WORLD_ADMIN, elite, 5, true);
    expect(a.status, JSON.stringify(a.json)).toBe(200);
    expect(a.json).toMatchObject({ ok: true, rating: 5, reliability_raised: true });
    const b = await rate(WORLD_ADMIN, control, 5);
    expect(b.json).toMatchObject({ ok: true, rating: 5 });
    expect(row(elite)).toBe("document|5.0|85.00");
    expect(row(control)).toBe("document|5.0|70.00");
    expect(relLines(elite)).toEqual([`${WORLD_ADMIN}|70|85`]);
    expect(relLines(control)).toEqual([]);

    const out = psql(sync(1));
    expect(out[0]).toMatch(/"counted": true/);
    expect(row(elite).split("|").slice(0, 2)).toEqual(["document", "5.0"]);
    expect(shown(elite)).toBeGreaterThanOrEqual(4.75);
    expect(row(control).split("|").slice(0, 2)).toEqual(["document", "4.0"]);
    expect(shown(control)).toBeLessThan(4.3);
    // a rated tournament game never moves reliability
    expect(row(elite).split("|")[2]).toBe("85.00");
  });

  it("never lowers: 97 stays 97 (no reliability line), 85 stays 85", async () => {
    const hi = captain(0);
    const exact = rostered(0, 0);
    setup({ [hi]: 97, [exact]: 85 }, [hi, exact]);
    for (const id of [hi, exact]) {
      const r = await rate(WORLD_ADMIN, id, 5, true);
      expect(r.json).toMatchObject({ ok: true, reliability_raised: false });
    }
    expect(row(hi).split("|")[2]).toBe("97.00");
    expect(row(exact).split("|")[2]).toBe("85.00");
    expect(relLines(hi)).toEqual([]);
    expect(relLines(exact)).toEqual([]);
  });

  it("an unverified player is refused, nothing changes, and a non-admin or signed-out caller is refused", async () => {
    const u = captain(0);
    setup({ [u]: 70 }, []);
    const before = row(u);
    const r = await rate(WORLD_ADMIN, u, 5, true);
    expect(r.status).toBe(400);
    expect(r.json.error).toBe("Verify this player first. Only verified players can be marked as known elite.");
    expect((await rate(rostered(0, 0), u, 5, true)).status).toBe(403);
    expect((await rate(null, u, 5, true)).status).toBe(401);
    expect(row(u)).toBe(before);
    expect(relLines(u)).toEqual([]);
  });

  it("without the tick reliability is untouched, and answers carry no reliability or raw score", async () => {
    const p = captain(0);
    setup({ [p]: 70 }, [p]);
    const r = await rate(WORLD_ADMIN, p, 4);
    expect(row(p).split("|")[2]).toBe("70.00");
    const e = await rate(WORLD_ADMIN, p, 4.5, true);
    expect(JSON.stringify([r.json, e.json])).not.toMatch(/"score"|"reliability"|"old_reliability"|star_rating/);
    expect(row(p).split("|")[2]).toBe("85.00");
  });
});
