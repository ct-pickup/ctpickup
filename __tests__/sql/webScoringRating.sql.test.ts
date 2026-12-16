import { describe, expect, it } from "vitest";

import { SQL_TESTS_ENABLED, sql } from "./harness";
import { W, captain, match, players, ratingMap, ratingsOf, sync, world } from "./tournamentWorld";

/**
 * The web scoring page saves through the same route as the phone, and the route's rating step is the database function
 * tournament_sync_match. These run that function the way the page drives it (save, save again, edit, edit back) against a real Postgres.
 */
describe.skipIf(!SQL_TESTS_ENABLED)("web scoring: editing a score never stacks rating changes (real Postgres)", () => {
  it("save, then edit twice, then edit back: the ratings equal saving the final score once", () => {
    const w: W = { matches: [{ n: 1, sa: 3, sb: 1 }] };
    const edit = (a: number, b: number) => `update public.tournament_matches set score_a = ${a}, score_b = ${b} where id = '${match(1)}'; ${sync(1)}`;
    const out = ratingMap(sql(`${world(w)} ${sync(1)} ${edit(0, 2)} ${edit(5, 0)} ${edit(3, 1)} ${ratingsOf(players(w))}`));
    const once = ratingMap(sql(`${world(w)} ${sync(1)} ${ratingsOf(players(w))}`));
    expect([...out.entries()]).toEqual([...once.entries()]);
  });

  it("nobody gains more than 2 in one game, a big score does not change that, and a 5 game day stops at 3", () => {
    const big: W = { matches: [{ n: 1, sa: 20, sb: 0 }] };
    const g = ratingMap(sql(`${world(big)} ${sync(1)} ${ratingsOf(players(big))}`));
    for (const r of g.values()) expect(Math.abs(r.score - 50)).toBeLessThanOrEqual(2);
    const day: W = { matches: [1, 2, 3, 4, 5].map((n) => ({ n, sa: 9, sb: 0, at: `2026-11-14 1${n}:00` })) };
    const d = ratingMap(sql(`${world(day)} ${[1, 2, 3, 4, 5].map(sync).join("\n")} ${ratingsOf([captain(0)])}`));
    expect(d.get(captain(0))!.score).toBeLessThanOrEqual(53);
    expect(d.get(captain(0))!.score).toBeGreaterThan(50);
  });
});
