/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack } from "./stack";
import { ADMIN, call, easternIn, person, resetWorld, rng, seedAdmin, seedPeople } from "./day";
import { buildLogScoreBody } from "@/lib/tournament/scoringUi";

/**
 * Full names on ADMIN pages only. The admin routes return "Sam Rivera"; every player-facing and public route keeps "Sam R."
 * (and never returns a full last name), against the real routes and a real Postgres.
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin pages show full names, players still see First L. (real Postgres)", () => {
  let tools: any, ratings: any, adminRoute: any, bracketAdmin: any, bracketPlayer: any, publicRoute: any, listRoute: any, mvp: any;
  let tid = "";
  const rand = rng(77);
  const people = Array.from({ length: 70 }, (_, i) => person(900 + i, rand));
  const P = (i: number) => people[i]!;
  const full = (p: (typeof people)[number]) => `${p.first} ${p.last}`;
  const caps: string[] = [];
  const captains: number[] = [];
  const members: number[][] = [];
  /** Unique, easy-to-spot last names so a leak is unmistakable (the generated ones repeat). */
  const LAST = ["Quillfeather", "Brightwater", "Stonebridge", "Hawthornely", "Marrowdale", "Pennyworth", "Ashgrovely", "Thistledown"];

  const asAdmin = (h: any, method: "GET" | "POST", path: string, body?: unknown, as: string | null = ADMIN) => call(h, method, path, { as, body, admin: true });

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    seedPeople(people);
    // a distinctive last name for everybody, plus awkward cases
    people.forEach((p, i) => {
      const last = `${LAST[i % LAST.length]}${i}`;
      psql(`update public.profiles set last_name = '${last}' where id = '${p.id}'`);
      p.last = last;
    });
    psql(`update public.profiles set last_name = null where id = '${P(5).id}'`); // no last name stored
    psql(`update public.profiles set first_name = '  Mary   Ann ', last_name = '  Van   Dyke ' where id = '${P(6).id}'`); // extra spaces
    psql(`update public.profiles set last_name = '.' where id = '${P(7).id}'`); // a dangling period only
    psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
    tools = await import("@/app/api/admin/tournaments/team-tools/route");
    ratings = await import("@/app/api/admin/ratings/route");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    bracketAdmin = await import("@/app/api/admin/tournaments/bracket/route");
    bracketPlayer = await import("@/app/api/tournament/bracket/route");
    publicRoute = await import("@/app/api/tournament/public/route");
    listRoute = await import("@/app/api/tournament/list/route");
    mvp = await import("@/app/api/tournament/mvp-vote/route");

    const mk = await asAdmin(adminRoute.POST, "POST", "/api/admin/tournaments", { action: "create", title: "Names Cup", slug: "names-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
    tid = mk.json.tournament.id;
    await asAdmin(adminRoute.POST, "POST", "/api/admin/tournaments", { action: "set_payment_options", tournament_id: tid, payment_mode: "manual", payment_instructions: "Venmo the organizer" });
    await asAdmin(adminRoute.POST, "POST", "/api/admin/tournaments", { action: "set_hub", tournament_id: tid });
    let next = 8;
    for (let t = 0; t < 8; t++) {
      const c = t === 0 ? 5 : next++; // team 0 is captained by the player with no last name
      captains.push(c);
      const r = await asAdmin(tools.POST, "POST", "/api/admin/tournaments/team-tools", { action: "add_team", tournament_id: tid, user_id: P(c).id, team_name: `Names Team ${t}`, captain_name: full(P(c)) });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      caps.push(r.json.captain_id);
      const mine: number[] = [];
      const need = t === 1 ? [6, 7] : [];
      for (let k = 0; k < 4; k++) mine.push(need[k] ?? next++);
      for (const i of mine) expect((await asAdmin(tools.POST, "POST", "/api/admin/tournaments/team-tools", { action: "add_player", captain_id: r.json.captain_id, user_id: P(i).id })).status).toBe(200);
      members.push(mine);
      const paid = await asAdmin(adminRoute.POST, "POST", "/api/admin/tournaments", { action: "mark_captain_paid", tournament_id: tid, captain_id: r.json.captain_id });
      expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    }
    const gen = await asAdmin(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { action: "generate", tournament_id: tid });
    expect(gen.status, JSON.stringify(gen.json)).toBe(200);
  }, 180000);
  afterAll(stopStack);

  const names = () => people.filter((_, i) => i !== 5 && i !== 6 && i !== 7).map((p) => ({ short: `${p.first} ${p.last[0]}.`, last: p.last }));

  describe("admin routes: full names", () => {
    it("Team tools: team list, captains and rosters show full names", async () => {
      const r = await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}`);
      expect(r.status).toBe(200);
      const team1 = r.json.teams.find((t: any) => t.team_name === "Names Team 1");
      const labels = team1.members.map((m: any) => m.name);
      expect(labels.some((n: string) => n.includes(" "))).toBe(true);
      expect(team1.captain).toBe(full(P(captains[1]!)));
      const t0 = r.json.teams.find((t: any) => t.team_name === "Names Team 0");
      expect(t0.captain).toBe(P(5).first); // no last name: just the first name, no gap, no period
      expect(t0.members[0].name).toBe(P(5).first);
    });

    it("Team tools: names with extra spaces collapse, and a lone period is not shown", async () => {
      const r = await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}`);
      const all = r.json.teams.flatMap((t: any) => t.members.map((m: any) => m.name));
      expect(all).toContain("Mary Ann Van Dyke");
      expect(all).toContain(P(7).first); // last name was only a period
      for (const n of all) {
        expect(n).not.toMatch(/\s{2,}|^\s|\s$|\.$|^\.|\s\./);
      }
    });

    it("Team tools: search finds by first name, last name, full name and username (partial, any case, extra spaces) and shows full names", async () => {
      const t = P(20);
      const queries = [t.first.toLowerCase(), t.last.toUpperCase().slice(0, 7), `  ${t.first}   ${t.last}  `, `${t.last} ${t.first}`, t.username.toUpperCase(), `${t.first.slice(0, 2)} ${t.last.slice(0, 5)}`];
      for (const q of queries) {
        const r = await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}&q=${encodeURIComponent(q)}`);
        expect(r.status).toBe(200);
        expect(r.json.players.map((p: any) => p.name), `q="${q}"`).toContain(full(t));
        expect(Object.keys(r.json.players[0]).sort()).toEqual(["name", "team", "user_id"]);
      }
      const dotted = await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}&q=${encodeURIComponent(`${t.first} ${t.last.slice(0, 3)}.`)}`);
      expect(dotted.json.players.map((p: any) => p.name)).toContain(full(t));
    });

    it("Team tools: sentences name people in full", async () => {
      const onTeam = P(members[2]![0]!);
      const r = await asAdmin(tools.POST, "POST", "/api/admin/tournaments/team-tools", { action: "add_player", captain_id: caps[3], user_id: onTeam.id });
      expect(r.status).toBe(409);
      expect(r.json.error).toContain(full(onTeam));
    });

    it("Ratings: Teams tab and All players tab show full names", async () => {
      const board = await asAdmin(ratings.GET, "GET", `/api/admin/ratings?tournament_id=${tid}`);
      expect(board.status).toBe(200);
      const bn = board.json.players.map((p: any) => p.name);
      expect(bn).toContain(full(P(captains[2]!)));
      expect(bn).toContain("Mary Ann Van Dyke");
      expect(bn).toContain(P(5).first);
      const t = P(30);
      const all = await asAdmin(ratings.GET, "GET", `/api/admin/ratings?scope=all&q=${encodeURIComponent(`${t.first} ${t.last}`)}`);
      expect(all.status).toBe(200);
      expect(all.json.players.map((p: any) => p.name)).toContain(full(t));
      const spaced = await asAdmin(ratings.GET, "GET", `/api/admin/ratings?scope=all&q=${encodeURIComponent(`  ${t.last.toUpperCase()}    ${t.first.toLowerCase()} `)}`);
      expect(spaced.json.players.map((p: any) => p.name)).toContain(full(t));
      expect((await asAdmin(ratings.GET, "GET", `/api/admin/ratings?scope=all&q=${encodeURIComponent("mary ann van")}`)).json.players.map((p: any) => p.name)).toContain("Mary Ann Van Dyke");
    });

    it("Scoring: the scorer list shows full names and the captain's profile name", async () => {
      const r = await asAdmin(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`);
      expect(r.status).toBe(200);
      const rp = r.json.roster_players.map((p: any) => p.name);
      expect(rp).toContain(full(P(captains[3]!)));
      expect(rp).toContain(full(P(members[3]![0]!)));
      expect(rp).toContain("Mary Ann Van Dyke");
      expect(rp).toContain(P(5).first);
      for (const n of rp) expect(n).not.toMatch(/\s{2,}|^\s|\s$|\.$/);
      expect(r.json.teams.every((t: any) => typeof t.team_name === "string")).toBe(true);
    });

    it("no admin route returns an email, Instagram handle, payment data, raw rating or score", async () => {
      const texts = [
        JSON.stringify((await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}`)).json),
        JSON.stringify((await asAdmin(tools.GET, "GET", `/api/admin/tournaments/team-tools?tournament_id=${tid}&q=a`)).json),
        JSON.stringify((await asAdmin(ratings.GET, "GET", `/api/admin/ratings?tournament_id=${tid}`)).json),
        JSON.stringify((await asAdmin(ratings.GET, "GET", "/api/admin/ratings?scope=all&q=a")).json),
        JSON.stringify((await asAdmin(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`)).json.roster_players),
      ];
      for (const t of texts) {
        for (const p of people) {
          expect(t).not.toContain(p.ig);
          expect(t).not.toContain(p.username);
        }
        expect(t).not.toMatch(/instagram|@|payment_method|stripe|email|"score"|star_rating|reliability|venmo/i);
      }
    });

    it("a non-admin and a signed-out caller are refused on every admin route", async () => {
      const urls: [any, string][] = [
        [tools.GET, `/api/admin/tournaments/team-tools?tournament_id=${tid}`],
        [tools.GET, `/api/admin/tournaments/team-tools?tournament_id=${tid}&q=a`],
        [ratings.GET, `/api/admin/ratings?tournament_id=${tid}`],
        [ratings.GET, "/api/admin/ratings?scope=all&q=a"],
        [bracketAdmin.GET, `/api/admin/tournaments/bracket?tournament_id=${tid}`],
      ];
      for (const [h, u] of urls) {
        const a = await asAdmin(h, "GET", u, undefined, P(20).id);
        const b = await asAdmin(h, "GET", u, undefined, null);
        expect([a.status, b.status], u).toEqual([403, 401]);
        expect(JSON.stringify([a.json, b.json])).not.toContain(P(20).last);
      }
    });
  });

  describe("player-facing and public routes: still First L.", () => {
    it("before the draw nothing names anybody; after it, rosters, the public route, the list and the bracket show First L. only", async () => {
      const viewer = P(members[0]![1]!).id;
      const mate = P(members[0]![0]!);
      const br = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: viewer });
      expect(br.status, JSON.stringify(br.json)).toBe(200);
      const shown = JSON.stringify(br.json);
      expect(shown).toContain(`${mate.first} ${mate.last[0]}.`);
      const pub = await call(publicRoute.GET, "GET", "/api/tournament/public", { as: viewer });
      const pubLoggedOut = await call(publicRoute.GET, "GET", "/api/tournament/public", { as: null });
      const list = await call(listRoute.GET, "GET", "/api/tournament/list", { as: viewer });
      for (const [label, c] of [["bracket", br], ["public", pub], ["public (logged out)", pubLoggedOut], ["list", list]] as const) {
        const text = JSON.stringify(c.json);
        for (const n of names()) expect(text, `${label} leaks the last name ${n.last}`).not.toContain(n.last);
        expect(text, label).not.toContain("Mary Ann Van Dyke");
        expect(text, label).not.toMatch(/Van Dyke/);
      }
    });

    it("top scorers and the MVP vote list show First L. even though the admin picked full names", async () => {
      const g = await asAdmin(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`);
      const match = g.json.matches.find((m: any) => m.stage === "group" && m.team_a_id && m.team_b_id);
      const scorer = g.json.roster_players.find((p: any) => p.team_id === match.team_a_id && p.name !== P(5).first);
      expect(scorer.name).toMatch(/\S+ \S+/); // the admin picked a full name
      const save = await asAdmin(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", buildLogScoreBody(tid, { id: match.id, stage: "group" }, { scoreA: "1", scoreB: "0", goals: [{ team_id: match.team_a_id, scorer_name: scorer.name, minute: "5", is_own_goal: false }], penaltyWinner: null }, false));
      expect(save.status, JSON.stringify(save.json)).toBe(200);
      const viewer = psql(`select user_id from public.tournament_roster where captain_id = '${match.team_a_id}' and status = 'accepted' limit 1`)[0]!;
      const br = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: viewer });
      expect(br.json.top_scorers.length).toBeGreaterThan(0);
      const lastName = scorer.name.split(" ").slice(1).join(" ");
      expect(br.json.top_scorers[0].scorer_name).toMatch(/^\S+ [A-Z]\.$/);
      const vote = await call(mvp.GET, "GET", `/api/tournament/mvp-vote?match_id=${match.id}`, { as: viewer });
      const all = JSON.stringify([br.json, vote.json]);
      for (const n of names()) expect(all).not.toContain(n.last);
      expect(all).not.toContain(lastName);
    });
  });
});
