import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack } from "./stack";
import { call, person, resetWorld, rng, seedAdmin, seedPeople, ADMIN } from "./day";
import { ADMIN as WORLD_ADMIN, captain, match, rostered, sync, world } from "../sql/tournamentWorld";

/**
 * The Verify button on the admin Ratings page, with the REAL routes, the real star trigger (player_ratings_set_star) and the real
 * apply_result_rating, in the scratch Postgres behind a real PostgREST (see stack.ts).
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin Ratings: Verify (real Postgres)", () => {
  let ratings: typeof import("@/app/api/admin/ratings/route");
  let tier: typeof import("@/app/api/admin/tier/route");
  const rand = rng(21);
  const people = Array.from({ length: 6 }, (_, i) => person(700 + i, rand));
  const rate = (as: string | null, user: string, value: unknown) => call(ratings.POST, "POST", "/api/admin/ratings", { as, body: { user_id: user, rating: value } });
  const verify = (as: string | null, user: string, verification: unknown = "document") => call(tier.POST, "POST", "/api/admin/tier", { as, body: { user_id: user, verification } });
  const row = (id: string) => psql(`select verification || '|' || star_rating || '|' || score from public.player_ratings where user_id = '${id}'`)[0]!;
  const shown = (id: string) => Number(psql(`select rating_exact from public.player_cards where user_id = '${id}'`)[0]);
  const auditLines = (id: string) => psql(`select actor_id || '|' || (detail->>'old_verification') || '|' || (detail->>'new_verification') from public.admin_audit_log where action = 'admin_set_verification' and detail->>'user_id' = '${id}' order by created_at, id::text`);

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    seedPeople(people);
    ratings = await import("@/app/api/admin/ratings/route");
    tier = await import("@/app/api/admin/tier/route");
  }, 120000);
  afterAll(stopStack);

  it("a list row says verified or not, with the star limits, and never a raw score, email, handle or payment data", async () => {
    const p = people[0]!;
    const g = await call(ratings.GET, "GET", `/api/admin/ratings?scope=all&q=${p.username}`, { as: ADMIN });
    const mine = g.json.players.find((x: { user_id: string }) => x.user_id === p.id);
    expect(mine).toMatchObject({ verified: false, star_cap: 3, star_cap_if_verified: 5 });
    expect(Object.keys(mine).sort()).toEqual(["manual", "name", "rated", "rating", "star_cap", "star_cap_if_verified", "user_id", "verified"]);
    expect(JSON.stringify(g.json)).not.toMatch(/"score"|"star_rating"|instagram|ig_handle|@|payment|stripe|email|reliability|username/i);
    // the Teams tab shape carries the same fields
    psql(`
      insert into public.tournaments (id, title, slug, is_active, max_teams) values ('00000000-0000-4000-8000-0000000000e9', 'Verify Cup', 'verify-cup', true, 12) on conflict do nothing;
      insert into public.tournament_captains (id, tournament_id, team_name, captain_name, user_id, status) values ('00000000-0000-4000-8000-0000000000f9', '00000000-0000-4000-8000-0000000000e9', 'Vees', 'x', '${p.id}', 'payment_received');
    `);
    const board = await call(ratings.GET, "GET", "/api/admin/ratings?tournament_id=00000000-0000-4000-8000-0000000000e9", { as: ADMIN });
    expect(board.json.players[0]).toMatchObject({ verified: false, star_cap: 3, star_cap_if_verified: 5 });
    expect(JSON.stringify(board.json)).not.toMatch(/"score"|"star_rating"|instagram|ig_handle|payment|email|reliability/i);
  });

  it("verifying writes document to both places, one audit line (who, player, old, new, time), and answers ok", async () => {
    const p = people[1]!;
    const r = await verify(ADMIN, p.id);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toEqual({ ok: true });
    expect(row(p.id).split("|")[0]).toBe("document");
    expect(psql(`select verification_level from public.profiles where id = '${p.id}'`)[0]).toBe("document");
    expect(auditLines(p.id)).toEqual([`${ADMIN}|self|document`]);
    expect(psql(`select count(*) from public.admin_audit_log where action = 'admin_set_verification' and detail->>'user_id' = '${p.id}' and detail ? 'at' and created_at is not null`)[0]).toBe("1");
    const g = await call(ratings.GET, "GET", `/api/admin/ratings?scope=all&q=${p.username}`, { as: ADMIN });
    expect(g.json.players.find((x: { user_id: string }) => x.user_id === p.id)).toMatchObject({ verified: true, star_cap: 5 });
  });

  it("the mobile Tier management calls keep working: a tier change with no verification writes no verification line and still answers { ok: true }", async () => {
    const p = people[2]!;
    const before = psql(`select count(*) from public.admin_audit_log where action = 'admin_set_verification'`)[0];
    const r = await call(tier.POST, "POST", "/api/admin/tier", { as: ADMIN, body: { user_id: p.id, tier: "silver" } });
    expect(r).toMatchObject({ status: 200, json: { ok: true } });
    expect(psql(`select count(*) from public.admin_audit_log where action = 'admin_set_verification'`)[0]).toBe(before);
    const v = await call(tier.POST, "POST", "/api/admin/tier", { as: ADMIN, body: { user_id: p.id, verification: "vouched" } });
    expect(v).toMatchObject({ status: 200, json: { ok: true } });
    expect(auditLines(p.id)).toEqual([`${ADMIN}|self|vouched`]);
  });

  it("a non-admin and a signed-out visitor are refused, nothing is verified and no line is written", async () => {
    const p = people[3]!;
    const before = psql(`select count(*) from public.admin_audit_log where action = 'admin_set_verification'`)[0];
    expect((await verify(people[4]!.id, p.id)).status).toBe(403);
    expect((await verify(null, p.id)).status).toBe(401);
    expect(row(p.id).split("|")[0]).toBe("self");
    expect(psql(`select count(*) from public.admin_audit_log where action = 'admin_set_verification'`)[0]).toBe(before);
  });

  it("a hand-set 4.0: verifying keeps the stored star and the shown rating at 4.0 (and an unverified one does not survive the next rated game)", async () => {
    resetWorld();
    // a rated tournament, two teams of five, a match already scored 2 to 0 for team 0; everybody starts at 50 with a settled history
    psql(world({ sizes: [5, 5], matches: [{ n: 1, sa: 2, sb: 0, winner: 0 }], score: 50, sessions: 12 }));
    const verified = captain(0);
    const unverified = rostered(0, 0);
    expect((await rate(WORLD_ADMIN, verified, 4)).json).toMatchObject({ ok: true, rating: 4 });
    expect((await rate(WORLD_ADMIN, unverified, 4)).json).toMatchObject({ ok: true, rating: 4 });
    expect(row(verified).split("|").slice(0, 2)).toEqual(["self", "4.0"]);

    // verify the first one: the star trigger runs on the verification change and must leave 4.0 alone
    const v = await verify(WORLD_ADMIN, verified);
    expect(v.json).toEqual({ ok: true });
    expect(row(verified).split("|").slice(0, 2)).toEqual(["document", "4.0"]);
    expect(shown(verified)).toBe(4);

    // the next rated game is applied by the real function (the winners gain a little, never more than 2)
    const out = psql(sync(1));
    expect(out[0]).toMatch(/"counted": true/);
    expect(row(verified).split("|").slice(0, 2)).toEqual(["document", "4.0"]);
    expect(shown(verified)).toBeGreaterThanOrEqual(4);
    expect(shown(verified)).toBeLessThan(4.25);
    // the same game pulls the unverified player down to the unverified ceiling, which is what the yellow note warns about
    expect(row(unverified).split("|").slice(0, 2)).toEqual(["self", "3.0"]);
    expect(shown(unverified)).toBeLessThanOrEqual(3.25);
    expect(match(1)).toBeTruthy();
  });
});
