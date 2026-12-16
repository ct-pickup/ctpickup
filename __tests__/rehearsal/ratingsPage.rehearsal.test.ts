import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack, token } from "./stack";
import { ADMIN, call, person, q, resetWorld, rng, seedAdmin, seedPeople } from "./day";

/**
 * The admin Ratings page's route, REAL, against the scratch Postgres with the real star triggers, the real player_cards view and the real
 * audit table (see stack.ts). Rating by hand must show exactly the typed number, never touch match history, and write one audit line per change.
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin Ratings page (real Postgres)", () => {
  let route: typeof import("@/app/api/admin/ratings/route");
  const rand = rng(5);
  const players = Array.from({ length: 4 }, (_, i) => person(300 + i, rand));
  const [a, b, c, d] = players as [typeof players[0], typeof players[0], typeof players[0], typeof players[0]];
  const set = (as: string | null, user: string, rating: unknown) => call(route.POST, "POST", "/api/admin/ratings", { as, body: { user_id: user, rating } });
  const shown = (id: string) => Number(psql(`select rating_exact from public.player_cards where user_id = '${id}'`)[0]);
  const history = () =>
    psql(`select (select count(*) from public.rating_events) || '|' || (select count(*) from public.pickup_runs) || '|' || (select count(*) from public.pickup_run_results) || '|' || (select count(*) from public.tournament_matches) || '|' || (select count(*) from public.rating_result_adjustments) || '|' || (select count(*) from public.points_events) || '|' || (select count(*) from public.session_attendance)`)[0];

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    seedPeople(players);
    // seedPeople gives everybody a rating row; the first player is made "unrated" (no row at all), like a fresh approval
    psql(`delete from public.rating_events where user_id = '${a.id}'; delete from public.player_ratings where user_id = '${a.id}';`);
    route = await import("@/app/api/admin/ratings/route");
  }, 120000);
  afterAll(stopStack);

  it("a player with no rating row gets one with the normal defaults, and the app shows exactly the typed number", async () => {
    expect(psql(`select count(*) from public.player_ratings where user_id = '${a.id}'`)[0]).toBe("0");
    const r = await set(ADMIN, a.id, "3.5");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, changed: true, previous: null, rating: 3.5 });
    expect(shown(a.id)).toBe(3.5);
    expect(psql(`select sessions || '|' || reliability || '|' || verification from public.player_ratings where user_id = '${a.id}'`)[0]).toBe("0|92.00|self");
  });

  it("setting it twice works, writes one audit line each time, and leaves match history exactly as it was", async () => {
    const before = history();
    const r2 = await set(ADMIN, a.id, "2.3");
    expect(r2.json).toMatchObject({ previous: 3.5, rating: 2.3 });
    expect(shown(a.id)).toBe(2.3);
    const again = await set(ADMIN, a.id, "2.3");
    expect(again.json.changed).toBe(false);
    expect(history()).toBe(before);
    const lines = q<{ actor_id: string; detail: { user_id: string; old_rating: number | null; new_rating: number } }>(`select jsonb_agg(to_jsonb(l) order by created_at, id::text) from public.admin_audit_log l where action = 'admin_set_rating'`);
    expect(lines.map((l) => [l.actor_id, l.detail.user_id, l.detail.old_rating, l.detail.new_rating])).toEqual([[ADMIN, a.id, null, 3.5], [ADMIN, a.id, 3.5, 2.3]]);
  });

  it("every rating on the scale shows exactly as typed, up and down, through the real star rule (no caps, no slow-moving star)", async () => {
    const grid: number[] = [0.5, 0.74, 0.75, 1, 1.24, 1.26, 2, 2.74, 3, 3.26, 3.74, 4, 4.24, 4.26, 4.5, 4.74, 4.76, 4.99, 5];
    for (let v = 0.5; v <= 5; v += 0.37) grid.push(Math.round(v * 100) / 100);
    for (const v of [...grid, ...[...grid].reverse()]) {
      const r = await set(ADMIN, b.id, v);
      expect(r.status, `${v}: ${JSON.stringify(r.json)}`).toBe(200);
      expect(shown(b.id), `typed ${v}`).toBe(r.json.rating);
      expect(Math.abs(r.json.rating - v), `typed ${v}`).toBeLessThanOrEqual(0.011);
    }
    // the stored half star always matches what is shown
    const star = Number(psql(`select star_rating from public.player_ratings where user_id = '${b.id}'`)[0]);
    expect(Math.round(shown(b.id) * 2) / 2).toBe(star);
  });

  it("an unverified player can be rated above 3 stars, and is told the app may move them down after their next rated game", async () => {
    const r = await set(ADMIN, c.id, 4.2);
    expect(r.json.rating).toBe(4.2);
    expect(shown(c.id)).toBe(4.2);
    expect(r.json.note).toMatch(/not verified enough for 4\.00 stars/);
  });

  it("the list shows the roster, 'x of y rated' follows the manual ratings, and nothing private is in it", async () => {
    psql(`delete from public.rating_events where user_id = '${d.id}';`); // d has never played a rated game and was never rated by hand
    psql(`
      insert into public.tournaments (id, title, slug, is_active, max_teams) values ('00000000-0000-4000-8000-0000000000e1', 'Rated Cup', 'rated-cup', true, 12) on conflict do nothing;
      insert into public.tournament_captains (id, tournament_id, team_name, captain_name, user_id, status) values
        ('00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000e1', 'Alphas', 'x', '${a.id}', 'payment_received'),
        ('00000000-0000-4000-8000-0000000000f2', '00000000-0000-4000-8000-0000000000e1', 'Bravos', 'y', '${d.id}', 'payment_pending');
      insert into public.tournament_roster (captain_id, tournament_id, user_id, status) values ('00000000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000e1', '${b.id}', 'accepted');
    `);
    const g = await call(route.GET, "GET", "/api/admin/ratings?tournament_id=00000000-0000-4000-8000-0000000000e1", { as: ADMIN });
    expect(g.status, JSON.stringify(g.json)).toBe(200);
    expect(g.json.total).toBe(3);
    // a and b were rated by hand above, d was seeded with no rated game: d is the only unrated one and sorts first
    expect(g.json.players[0].name).toBe(`${d.first} ${d.last[0]}.`);
    expect(g.json.rated_count).toBe(2);
    const text = JSON.stringify(g.json);
    expect(text).not.toMatch(/"score"|instagram|ig_handle|payment|reliability/i);
    for (const t of g.json.teams) expect(typeof t.average === "number" || t.average === null).toBe(true);
    const alphas = g.json.teams.find((t: { team_name: string }) => t.team_name === "Alphas");
    expect(alphas.rated_players).toBe(2);
  });

  it("a non-admin and a signed-out visitor are refused, and nothing is written", async () => {
    const lines = psql(`select count(*) from public.admin_audit_log where action = 'admin_set_rating'`)[0];
    expect((await set(d.id, d.id, 5)).status).toBe(403);
    expect((await set(null, d.id, 5)).status).toBe(401);
    expect(psql(`select count(*) from public.admin_audit_log where action = 'admin_set_rating'`)[0]).toBe(lines);
    void token;
  });

  it("bad numbers and unknown players are refused with a sentence", async () => {
    for (const v of ["", "abc", "0.4", "5.1"]) {
      const r = await set(ADMIN, d.id, v);
      expect(r.status).toBe(400);
      expect(r.json.error).toMatch(/^[A-Z].*\.$/);
    }
    expect((await set(ADMIN, "00000000-0000-4000-8000-00000000dead", 3)).status).toBe(404);
  });
});
