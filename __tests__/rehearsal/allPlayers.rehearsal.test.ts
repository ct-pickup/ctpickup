import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack } from "./stack";
import { ADMIN, call, person, resetWorld, rng, seedAdmin, seedPeople } from "./day";

/**
 * Admin Ratings page, "All players": the real route against the scratch Postgres (real PostgREST, real star triggers and player_cards view).
 * Players here are on NO tournament roster at all.
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin Ratings: All players (real Postgres)", () => {
  let route: typeof import("@/app/api/admin/ratings/route");
  const rand = rng(11);
  const people = Array.from({ length: 60 }, (_, i) => person(i, rand));
  const find = (qs: string, as: string | null = ADMIN) => call(route.GET, "GET", `/api/admin/ratings?scope=all${qs}`, { as });
  const set = (user: string, rating: unknown, as: string | null = ADMIN) => call(route.POST, "POST", "/api/admin/ratings", { as, body: { user_id: user, rating } });
  const shown = (id: string) => Number(psql(`select rating_exact from public.player_cards where user_id = '${id}'`)[0]);
  const history = () =>
    psql(`select (select count(*) from public.rating_events) || '|' || (select count(*) from public.pickup_runs) || '|' || (select count(*) from public.pickup_run_results) || '|' || (select count(*) from public.tournament_matches) || '|' || (select count(*) from public.rating_result_adjustments) || '|' || (select count(*) from public.points_events) || '|' || (select count(*) from public.session_attendance)`)[0];
  const short = (p: (typeof people)[number]) => `${p.first} ${p.last}`; // admin routes show full names

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    seedPeople(people);
    // 10 players are brand new: no rating row and no rated game
    for (const p of people.slice(0, 10)) psql(`delete from public.rating_events where user_id = '${p.id}'; delete from public.player_ratings where user_id = '${p.id}';`);
    // 5 players are not approved yet
    for (const p of people.slice(5, 10)) psql(`update public.profiles set approved = false where id = '${p.id}'`);
    route = await import("@/app/api/admin/ratings/route");
  }, 120000);
  afterAll(stopStack);

  it("finds a player by part of a name or username, in any letter case, even when on no roster", async () => {
    const target = people[3]!;
    for (const q of [target.first.toLowerCase(), target.last.toUpperCase().slice(0, 3), target.username.toUpperCase()]) {
      const r = await find(`&q=${encodeURIComponent(q)}`);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      const needle = q.toLowerCase();
      const expected = people.filter((p) => [p.first, p.last, p.username].some((v) => v.toLowerCase().includes(needle)));
      expect(r.json.players.length).toBe(Math.min(25, expected.length));
      // a very common word fills the 25 row page, so only a short list must contain the player
      if (expected.length <= 25) expect(r.json.players.map((x: { user_id: string }) => x.user_id)).toContain(target.id);
      for (const x of r.json.players) expect(expected.map((e) => e.id)).toContain(x.user_id);
    }
  });

  it("every typed word must match: first and last name together, and the names show as First L.", async () => {
    const t = people[41]!;
    const r = await find(`&q=${encodeURIComponent(`${t.first} ${t.last}`.toLowerCase())}`);
    const expected = people.filter((p) => p.first.toLowerCase().includes(t.first.toLowerCase()) && p.last.toLowerCase().includes(t.last.toLowerCase()));
    expect(r.json.players.map((x: { name: string }) => x.name).sort()).toEqual(expected.map(short).sort());
  });

  it("pages of 25 with no repeats until the end, then no next page", async () => {
    const seen: string[] = [];
    let offset = 0;
    let pages = 0;
    for (;;) {
      const r = await find(`&offset=${offset}`);
      expect(r.json.players.length).toBeLessThanOrEqual(25);
      seen.push(...r.json.players.map((x: { user_id: string }) => x.user_id));
      pages += 1;
      if (r.json.next_offset == null) break;
      offset = r.json.next_offset;
      expect(pages).toBeLessThan(10);
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe(61); // 60 players and the admin
    expect(pages).toBe(3);
  });

  it("'unrated only' returns just the unrated, 'approved only' just the approved, and both together combine", async () => {
    const un = await find("&unrated=1");
    expect(un.json.players.every((x: { rated: boolean }) => !x.rated)).toBe(true);
    expect(un.json.players.length).toBeGreaterThanOrEqual(10);
    const ids = un.json.players.map((x: { user_id: string }) => x.user_id);
    for (const p of people.slice(0, 10)) expect(ids).toContain(p.id);
    const ap = await find("&approved=1&offset=0");
    const approvedIds = ap.json.players.map((x: { user_id: string }) => x.user_id);
    for (const p of people.slice(5, 10)) expect(approvedIds).not.toContain(p.id);
    const both = await find("&unrated=1&approved=1");
    const bothIds = both.json.players.map((x: { user_id: string }) => x.user_id);
    expect(bothIds).toContain(people[0]!.id);
    for (const p of people.slice(5, 10)) expect(bothIds).not.toContain(p.id);
  });

  it("rates a player who is on no roster: the app shows the typed number, one audit line, no match history touched, and the unrated tag goes", async () => {
    const p = people[0]!;
    const before = history();
    const r = await set(p.id, "3.5");
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, changed: true, previous: null, rating: 3.5 });
    expect(shown(p.id)).toBe(3.5);
    expect(history()).toBe(before);
    const lines = psql(`select (detail->>'user_id') || '|' || coalesce(detail->>'tournament_id', 'none') || '|' || actor_id from public.admin_audit_log where action = 'admin_set_rating' and detail->>'user_id' = '${p.id}'`);
    expect(lines).toEqual([`${p.id}|none|${ADMIN}`]);
    const again = await find(`&q=${encodeURIComponent(p.username)}`);
    const row = again.json.players.find((x: { user_id: string }) => x.user_id === p.id);
    expect(row).toMatchObject({ rated: true, rating: 3.5, name: short(p) });
    expect((await find("&unrated=1")).json.players.map((x: { user_id: string }) => x.user_id)).not.toContain(p.id);
    // undo (the page sends the previous value again): a second change writes a second line
    expect((await set(p.id, "2")).json).toMatchObject({ previous: 3.5, rating: 2 });
    expect(shown(p.id)).toBe(2);
  });

  it("odd text in the search box cannot break the query or widen it", async () => {
    for (const q of ["a,b)", "%", "*", "_", "x.eq.1", "')--", "a\"b", "  ", "🙂"]) {
      const r = await find(`&q=${encodeURIComponent(q)}`);
      expect(r.status, q).toBe(200);
    }
    const none = await find(`&q=${encodeURIComponent("zzzzzz")}`);
    expect(none.json.players).toEqual([]);
    expect(none.json.next_offset).toBeNull();
    // a % alone does not mean "everything": it is dropped, so it behaves like an empty search
    expect((await find("&q=%25")).json.players.length).toBe(25);
  });

  it("the response never carries a raw score, email, Instagram handle, payment data or username", async () => {
    const texts = [await find(""), await find("&q=sam"), await find("&unrated=1"), await find(`&q=${people[3]!.username}`)].map((r) => JSON.stringify(r.json));
    for (const t of texts) {
      expect(t).not.toMatch(/"score"|"star_rating"|instagram|ig_handle|@|payment|stripe|zelle|paypal|email|reliability|username|user\d+/i);
    }
    const r = await find("");
    for (const x of r.json.players) expect(Object.keys(x).sort()).toEqual(["manual", "name", "rated", "rating", "star_cap", "star_cap_if_verified", "user_id", "verified"]);
  });

  it("a non-admin and a signed-out visitor are refused on the search and the write, and nothing is written", async () => {
    const lines = psql(`select count(*) from public.admin_audit_log where action = 'admin_set_rating'`)[0];
    const player = people[20]!.id;
    expect((await find("", player)).status).toBe(403);
    expect((await find("&q=sam", null)).status).toBe(401);
    expect((await set(people[2]!.id, 4, player)).status).toBe(403);
    expect(psql(`select count(*) from public.admin_audit_log where action = 'admin_set_rating'`)[0]).toBe(lines);
  });
});
