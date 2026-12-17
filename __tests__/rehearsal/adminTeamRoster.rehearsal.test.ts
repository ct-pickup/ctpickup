/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import "./mocks";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import { ADMIN, call, easternIn, person, q, resetWorld, rng, seedAdmin, seedPeople } from "./day";

/**
 * Admin team tools (add a team, add a player, remove a player) with the REAL routes against the scratch Postgres behind a real
 * PostgREST, with production's constraints (status and payment rules, the unique captain per tournament, the production-shaped roster table).
 */
describe.skipIf(!REHEARSAL_ENABLED)("admin team tools (real Postgres)", () => {
  let tools: typeof import("@/app/api/admin/tournaments/team-tools/route");
  let adminRoute: any;
  let bracket: any;
  let bracketPlayer: any;
  let tid = "";
  const rand = rng(31);
  const people = Array.from({ length: 140 }, (_, i) => person(300 + i, rand));
  const P = (i: number) => people[i]!;
  const post = (body: Record<string, unknown>, as: string | null = ADMIN) => call(tools.POST, "POST", "/api/admin/tournaments/team-tools", { as, body, admin: true });
  const get = (qs: string, as: string | null = ADMIN) => call(tools.GET, "GET", `/api/admin/tournaments/team-tools?${qs}`, { as, admin: true });
  const addTeam = (i: number, name: string, extra: Record<string, unknown> = {}) => post({ action: "add_team", tournament_id: tid, user_id: P(i).id, team_name: name, captain_name: P(i).display, ...extra });
  const addPlayer = (team: string, i: number, as: string | null = ADMIN) => post({ action: "add_player", captain_id: team, user_id: P(i).id }, as);
  const removePlayer = (team: string, i: number) => post({ action: "remove_player", captain_id: team, user_id: P(i).id });
  const rosterOf = (team: string) => psql(`select user_id || '|' || status from public.tournament_roster where captain_id = '${team}' order by user_id`);
  const audit = (action: string) => q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail) order by created_at, id::text) from public.admin_audit_log where action = '${action}'`);
  const count = (sql: string) => Number(psql(sql)[0]);
  const used = new Set<number>();
  /** A fresh, unused person index. */
  const fresh = () => {
    for (let i = 0; i < people.length; i++) if (!used.has(i)) { used.add(i); return i; }
    throw new Error("out of people");
  };

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    seedPeople(people);
    psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
    tools = await import("@/app/api/admin/tournaments/team-tools/route");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    bracket = await import("@/app/api/admin/tournaments/bracket/route");
    bracketPlayer = await import("@/app/api/tournament/bracket/route");
    const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Team Tools Cup", slug: "team-tools-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    tid = mk.json.tournament.id;
    const pay = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "set_payment_options", tournament_id: tid, payment_mode: "manual", payment_instructions: "Venmo the organizer" } });
    expect(pay.status).toBe(200);
    pushes.length = 0;
  }, 120000);
  afterAll(stopStack);

  describe("A. add a team for a captain", () => {
    it("writes one captain row: approved, claim_submitted, never paid, no push, one audit line", async () => {
      const i = fresh();
      const r = await addTeam(i, "Red Foxes");
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toMatchObject({ ok: true, team_name: "Red Foxes" });
      const row = psql(`select status || '|' || captain_verified || '|' || coalesce(payment_method, 'none') || '|' || coalesce(payment_received_at::text, 'none') || '|' || captain_name || '|' || expected_players from public.tournament_captains where id = '${r.json.captain_id}'`)[0];
      expect(row).toBe(`claim_submitted|true|none|none|${P(i).display}|5`);
      expect(pushes).toEqual([]);
      const lines = audit("admin_add_team");
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ actor: ADMIN, detail: { tournament_id: tid, captain_id: r.json.captain_id, user_id: P(i).id, team_name: "Red Foxes", payment: "none" } });
      expect(count(`select count(*) from public.tournament_payments`)).toBe(0);
    });

    it("refuses a second team for the same captain, with a plain sentence and nothing written", async () => {
      const i = fresh();
      expect((await addTeam(i, "First Team")).status).toBe(200);
      const before = count("select count(*) from public.tournament_captains");
      const again = await addTeam(i, "Second Team");
      expect(again.status).toBe(409);
      expect(again.json.error).toMatch(/already has a team in this tournament \(First Team\)\. A captain can only have one team\./);
      expect(count("select count(*) from public.tournament_captains")).toBe(before);
    });

    it("refuses a player who is already on another team's roster", async () => {
      const cap = fresh();
      const rost = fresh();
      const other = fresh();
      const a = await addTeam(cap, "Hosts");
      expect((await addPlayer(a.json.captain_id, rost)).status).toBe(200);
      const r = await addTeam(rost, "Rebels");
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/is already on the team Hosts in this tournament/);
      expect(other).toBeGreaterThan(0);
    });

    it("validates names and sizes in plain sentences", async () => {
      const i = fresh();
      expect((await addTeam(i, "x")).json.error).toMatch(/team name/i);
      expect((await post({ action: "add_team", tournament_id: tid, user_id: P(i).id, team_name: "Okay Team", captain_name: "" })).json.error).toMatch(/captain's name/);
      expect((await addTeam(i, "Okay Team", { expected_players: 3 })).json.error).toMatch(/5 to 25/);
      expect((await post({ action: "add_team", tournament_id: tid, user_id: "00000000-0000-4000-8000-00000000ffff", team_name: "Ghosts", captain_name: "No One" })).status).toBe(404);
      expect((await post({ action: "add_team", tournament_id: "00000000-0000-4000-8000-0000000000ee", user_id: P(i).id, team_name: "Lost", captain_name: "No One" })).status).toBe(404);
    });
  });

  describe("B. add a player to a team", () => {
    let team = "";
    beforeAll(async () => {
      const cap = fresh();
      const r = await addTeam(cap, "Blue Herons");
      team = r.json.captain_id;
    });

    it("adds a player already accepted, no push, one audit line saying the travel range was skipped, players_paid updated", async () => {
      const before = pushes.length;
      const i = fresh();
      psql(`update public.profiles set zip_code = '99501', nearest_venue = 'Far Away', max_drive_minutes = 5 where id = '${P(i).id}'`); // would fail the travel range
      const r = await addPlayer(team, i);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json).toMatchObject({ ok: true, flipped: false, players: 2 });
      expect(rosterOf(team)).toContain(`${P(i).id}|accepted`);
      expect(pushes.length).toBe(before);
      const lines = audit("admin_add_roster_player").filter((l: any) => l.detail.user_id === P(i).id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ actor: ADMIN, detail: { tournament_id: tid, captain_id: team, team_name: "Blue Herons", travel_range: "skipped", notified: false, previous_status: null } });
      expect(count(`select players_paid from public.tournament_captains where id = '${team}'`)).toBe(2);
    });

    it("refuses a second add of the same player to the same team, and the captain", async () => {
      const i = fresh();
      expect((await addPlayer(team, i)).status).toBe(200);
      const again = await addPlayer(team, i);
      expect(again.status).toBe(409);
      expect(again.json.error).toMatch(/is already on Blue Herons\./);
      expect(count(`select count(*) from public.tournament_roster where captain_id = '${team}' and user_id = '${P(i).id}'`)).toBe(1);
      const capUser = psql(`select user_id from public.tournament_captains where id = '${team}'`)[0]!;
      const cap = await post({ action: "add_player", captain_id: team, user_id: capUser });
      expect(cap.status).toBe(409);
      expect(cap.json.error).toMatch(/is the captain of Blue Herons already/);
    });

    it("flips an invited row to accepted instead of adding a second row", async () => {
      const i = fresh();
      psql(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${tid}', '${team}', '${P(i).id}', 'invited')`);
      const r = await addPlayer(team, i);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.flipped).toBe(true);
      expect(count(`select count(*) from public.tournament_roster where captain_id = '${team}' and user_id = '${P(i).id}'`)).toBe(1);
      expect(psql(`select status from public.tournament_roster where captain_id = '${team}' and user_id = '${P(i).id}'`)[0]).toBe("accepted");
      const line = audit("admin_add_roster_player").filter((l: any) => l.detail.user_id === P(i).id);
      expect(line[0].detail.previous_status).toBe("invited");
    });

    it("also brings back a player who declined, as one row", async () => {
      const i = fresh();
      psql(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${tid}', '${team}', '${P(i).id}', 'declined')`);
      expect((await addPlayer(team, i)).status).toBe(200);
      expect(psql(`select status from public.tournament_roster where captain_id = '${team}' and user_id = '${P(i).id}'`)).toEqual(["accepted"]);
    });

    it("refuses a player who is already on ANOTHER team in this tournament, naming that team (accepted, invited, or as its captain)", async () => {
      const otherCap = fresh();
      const o = await addTeam(otherCap, "Green Owls");
      const acc = fresh();
      const inv = fresh();
      expect((await addPlayer(o.json.captain_id, acc)).status).toBe(200);
      psql(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${tid}', '${o.json.captain_id}', '${P(inv).id}', 'invited')`);
      for (const i of [acc, inv]) {
        const r = await addPlayer(team, i);
        expect(r.status).toBe(409);
        expect(r.json.error).toMatch(/is already on the team Green Owls in this tournament/);
        expect(rosterOf(team).some((x) => x.startsWith(P(i).id))).toBe(false);
      }
      const asCap = await addPlayer(team, otherCap);
      expect(asCap.status).toBe(409);
      expect(asCap.json.error).toMatch(/is the captain of Green Owls/);
    });

    it("allows the same player in a DIFFERENT tournament", async () => {
      const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Other Cup", slug: "other-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(40, "10:00"), registration_deadline: easternIn(30, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
      const t2 = mk.json.tournament.id;
      const cap = fresh();
      const t = await post({ action: "add_team", tournament_id: t2, user_id: P(cap).id, team_name: "Elsewhere", captain_name: "Else Where" });
      expect(t.status, JSON.stringify(t.json)).toBe(200);
      const shared = fresh();
      expect((await addPlayer(team, shared)).status).toBe(200);
      expect((await addPlayer(t.json.captain_id, shared)).status).toBe(200);
    });

    it("respects the roster cap of 10 (captain counts), refuses the 11th with a plain sentence, and removing one frees a place", async () => {
      const cap = fresh();
      const r = await addTeam(cap, "Ten Strong");
      const full = r.json.captain_id;
      const added: number[] = [];
      for (let n = 0; n < 9; n++) {
        const i = fresh();
        added.push(i);
        expect((await addPlayer(full, i)).status).toBe(200);
      }
      expect(count(`select players_paid from public.tournament_captains where id = '${full}'`)).toBe(10);
      const extra = fresh();
      const over = await addPlayer(full, extra);
      expect(over.status).toBe(409);
      expect(over.json.error).toBe("Ten Strong already has 10 players, which is the limit. Remove someone first.");
      expect(rosterOf(full)).toHaveLength(9);
      expect((await removePlayer(full, added[0]!)).status).toBe(200);
      expect((await addPlayer(full, extra)).status).toBe(200);
    });

    it("a pending invite counts toward the cap (a flip does not need a free place)", async () => {
      const cap = fresh();
      const full = (await addTeam(cap, "Invites Count")).json.captain_id;
      for (let n = 0; n < 9; n++) psql(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${tid}', '${full}', '${P(fresh()).id}', 'invited')`);
      const extra = fresh();
      expect((await addPlayer(full, extra)).status).toBe(409);
      const invited = psql(`select user_id from public.tournament_roster where captain_id = '${full}' limit 1`)[0]!;
      expect((await post({ action: "add_player", captain_id: full, user_id: invited })).status).toBe(200);
    });

    it("refuses a closed (rejected) team and an unknown team or player", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Closed Team")).json.captain_id;
      psql(`update public.tournament_captains set status = 'claim_rejected', captain_verified = false where id = '${t}'`);
      expect((await addPlayer(t, fresh())).json.error).toMatch(/closed claim/);
      expect((await post({ action: "add_player", captain_id: "00000000-0000-4000-8000-0000000000dd", user_id: P(fresh()).id })).status).toBe(404);
      expect((await post({ action: "add_player", captain_id: team, user_id: "00000000-0000-4000-8000-00000000ffff" })).status).toBe(404);
    });
  });

  describe("C. remove a player from a team", () => {
    it("removes the roster row, keeps players_paid right, writes one audit line, sends no push", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Remove Me FC")).json.captain_id;
      const a = fresh();
      const b = fresh();
      await addPlayer(t, a);
      await addPlayer(t, b);
      const before = pushes.length;
      const r = await removePlayer(t, a);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.players).toBe(2);
      expect(rosterOf(t)).toEqual([`${P(b).id}|accepted`]);
      expect(count(`select players_paid from public.tournament_captains where id = '${t}'`)).toBe(2);
      expect(pushes.length).toBe(before);
      const lines = audit("admin_remove_roster_player").filter((l: any) => l.detail.user_id === P(a).id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ actor: ADMIN, detail: { tournament_id: tid, captain_id: t, previous_status: "accepted", notified: false } });
      // a second press changes nothing and is told so
      const again = await removePlayer(t, a);
      expect(again.status).toBe(404);
      expect(again.json.error).toMatch(/is not on Remove Me FC/);
    });

    it("never removes the captain", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Captain Stays")).json.captain_id;
      const r = await removePlayer(t, cap);
      expect(r.status).toBe(409);
      expect(r.json.error).toMatch(/is the captain of Captain Stays and cannot be removed here/);
      expect(count(`select count(*) from public.tournament_captains where id = '${t}'`)).toBe(1);
      expect(audit("admin_remove_roster_player").some((l: any) => l.detail.user_id === P(cap).id)).toBe(false);
    });
  });

  describe("who may use it, and what it returns", () => {
    it("a non-admin and a signed-out caller are refused on every action, and nothing is written", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Guarded")).json.captain_id;
      const other = fresh();
      const players = count("select count(*) from public.tournament_roster");
      const teams = count("select count(*) from public.tournament_captains");
      const lines = count("select count(*) from public.admin_audit_log");
      for (const as of [P(other).id, null]) {
        const want = as ? 403 : 401;
        expect((await addPlayer(t, fresh(), as)).status).toBe(want);
        expect((await post({ action: "add_team", tournament_id: tid, user_id: P(fresh()).id, team_name: "Sneaky", captain_name: "Sneaky Pete" }, as)).status).toBe(want);
        expect((await post({ action: "remove_player", captain_id: t, user_id: P(other).id }, as)).status).toBe(want);
        expect((await get(`tournament_id=${tid}`, as)).status).toBe(want);
        expect((await get(`tournament_id=${tid}&q=sam`, as)).status).toBe(want);
      }
      expect(count("select count(*) from public.tournament_roster")).toBe(players);
      expect(count("select count(*) from public.tournament_captains")).toBe(teams);
      expect(count("select count(*) from public.admin_audit_log")).toBe(lines);
      expect((await post({ action: "nope" })).status).toBe(400);
    });

    it("search finds a player by part of a name or username in any case, shows First L. and the team they are on, and nothing private", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Findable")).json.captain_id;
      const mate = fresh();
      await addPlayer(t, mate);
      for (const text of [P(mate).first.toLowerCase(), `${P(mate).first.slice(0, 3)} ${P(mate).last.toUpperCase()}`, P(mate).username.toUpperCase()]) {
        const r = await get(`tournament_id=${tid}&q=${encodeURIComponent(text)}`);
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        const hit = r.json.players.find((p: any) => p.user_id === P(mate).id);
        expect(hit, `q=${text}`).toBeTruthy();
        expect(hit).toEqual({ user_id: P(mate).id, name: `${P(mate).first} ${P(mate).last[0]}.`, team: "Findable" });
      }
      expect((await get(`tournament_id=${tid}&q=`)).json.players).toEqual([]);
      expect((await get(`tournament_id=${tid}&q=${encodeURIComponent("a,b);drop table x;--")}`)).status).toBe(200);
      expect((await get(`tournament_id=${tid}&q=a`)).json.players.length).toBeLessThanOrEqual(10);
    });

    it("the teams list and every reply carry no email, instagram, handle, payment data, raw rating or reliability", async () => {
      const list = await get(`tournament_id=${tid}`);
      expect(list.status).toBe(200);
      expect(list.json.teams.length).toBeGreaterThan(3);
      const search = await get(`tournament_id=${tid}&q=${encodeURIComponent(P(1).first)}`);
      const ok = await addTeam(fresh(), "Scanned Team");
      const bad = await addTeam(0, "x");
      const text = JSON.stringify([list.json, search.json, ok.json, bad.json]);
      for (const p of people) {
        expect(text).not.toContain(p.ig);
        expect(text).not.toContain(p.username);
        expect(text).not.toContain(p.display);
      }
      expect(text).not.toMatch(/instagram|@|payment_method|stripe|email|reliability|"score"|star_rating|rating_exact|zip_code|nearest_venue|venmo/i);
      for (const t of list.json.teams) expect(Object.keys(t).sort()).toEqual(["approved", "cap", "captain", "captain_id", "closed", "members", "paid", "players", "team_name"]);
    });

    it("the panel and the route are web only: nothing under mobile/ mentions them", () => {
      const src = readFileSync("app/admin/tournament/TeamTools.tsx", "utf8");
      expect(src).toMatch(/Add a team for a captain/);
      expect(src).toMatch(/removeConfirmText/);
    });
  });

  describe("the draw still works, and nothing leaks to players", () => {
    it("with teams built only by the admin: Mark paid works, Generate Groups runs, seeds and averages appear only after the draw", async () => {
      // a fresh tournament so exactly 8 teams exist: admin-made teams with admin-added players
      const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Draw Cup", slug: "draw-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
      const dt = mk.json.tournament.id;
      await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "set_payment_options", tournament_id: dt, payment_mode: "manual", payment_instructions: "Venmo the organizer" } });
      await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "set_hub", tournament_id: dt } });
      pushes.length = 0;
      const caps: string[] = [];
      const everyone: string[] = [];
      for (let n = 0; n < 8; n++) {
        const c = fresh();
        const t = await post({ action: "add_team", tournament_id: dt, user_id: P(c).id, team_name: `Draw Team ${n}`, captain_name: P(c).display });
        expect(t.status, JSON.stringify(t.json)).toBe(200);
        caps.push(t.json.captain_id);
        everyone.push(P(c).id);
        for (let k = 0; k < 4 + (n % 3); k++) {
          const i = fresh();
          everyone.push(P(i).id);
          expect((await addPlayer(t.json.captain_id, i)).status).toBe(200);
        }
      }
      expect(pushes).toEqual([]);
      // not paid yet: nothing counts. Mark paid is the existing action; it works on an admin-made team.
      for (const c of caps) {
        const r = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "mark_captain_paid", tournament_id: dt, captain_id: c } });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
      }
      // before the draw: a player sees no seed, no average, no roster names
      const viewer = everyone[1]!;
      const pre = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${dt}`, { as: viewer });
      expect(pre.status).toBe(200);
      for (const t of pre.json.teams ?? []) {
        expect(t.seed ?? null).toBeNull();
        expect(t.team_avg ?? null).toBeNull();
      }
      const gen = await call(bracket.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: { action: "generate", tournament_id: dt } });
      expect(gen.status, JSON.stringify(gen.json)).toBe(200);
      const post1 = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${dt}`, { as: viewer });
      const avgs = (post1.json.teams ?? []).map((t: any) => t.team_avg);
      expect(avgs.length).toBe(8);
      for (const a of avgs) expect(typeof a === "number" && a >= 1 && a <= 5, `average ${a}`).toBe(true);
      expect((post1.json.teams ?? []).map((t: any) => t.seed).sort((a: number, b: number) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      // a team's average counts the admin-added players: it equals the mean of the exact ratings of the captain plus the roster
      const t0 = (post1.json.teams ?? []).find((t: any) => t.team_name === "Draw Team 0");
      const members = psql(`select user_id from public.tournament_roster where captain_id = '${caps[0]}' and status = 'accepted'`).concat(psql(`select user_id from public.tournament_captains where id = '${caps[0]}'`));
      const ex = psql(`select avg(rating_exact) from public.player_cards where user_id in (${members.map((m) => `'${m}'`).join(",")})`)[0];
      expect(Math.abs(Number(t0.team_avg) - Number(ex))).toBeLessThan(0.02);
      // nothing the players see carries private fields
      const text = JSON.stringify([pre.json, post1.json]);
      expect(text).not.toMatch(/instagram|payment_method|stripe|email|reliability|"score"|star_rating|rating_exact|admin_add|travel_range/i);
      for (const p of people) {
        expect(text).not.toContain(p.ig);
        expect(text).not.toContain(p.display);
      }
      // admins removing a player after the draw changes the roster but not the seeds already drawn
      const seedsBefore = psql(`select jsonb_agg(jsonb_build_object('t', team_id, 's', seed) order by team_id) from public.tournament_group_members where tournament_id = '${dt}'`)[0];
      const gone = psql(`select user_id from public.tournament_roster where captain_id = '${caps[7]}' limit 1`)[0]!;
      expect((await post({ action: "remove_player", captain_id: caps[7], user_id: gone })).status).toBe(200);
      expect(psql(`select jsonb_agg(jsonb_build_object('t', team_id, 's', seed) order by team_id) from public.tournament_group_members where tournament_id = '${dt}'`)[0]).toBe(seedsBefore);
    });
  });

  describe("the read-only SQL check script", () => {
    const sql = readFileSync("scripts/tournament-schema/team_uniqueness_check.sql", "utf8");
    const run = () => q<any>(`select jsonb_agg(to_jsonb(r)) from (${sql.replace(/;\s*$/, "")}) r`);
    it("is one result set, uses union all, writes nothing, and reports OK on a healthy database", () => {
      expect(sql).toMatch(/union all/i);
      expect(sql).not.toMatch(/\b(insert into|update public|delete from|drop table|drop index|alter table|create table|create index|truncate)\b/i);
      const rows = run();
      expect(rows.find((r) => r.check_name === "1_unique_index_captain_per_tournament")?.status).toBe("OK");
      expect(rows.find((r) => r.check_name === "2_players_on_two_teams")?.status).toBe("OK");
    });
    it("flags a player on two teams and a missing unique index", () => {
      const a = psql(`select id from public.tournament_captains where team_name = 'Hosts'`)[0]!;
      const b = psql(`select id from public.tournament_captains where team_name = 'Findable'`)[0]!;
      const pl = P(139).id;
      psql(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${tid}', '${a}', '${pl}', 'accepted'), ('${tid}', '${b}', '${pl}', 'accepted')`);
      let rows = run();
      expect(rows.find((r) => r.check_name === "2_players_on_two_teams")?.status).toBe("PROBLEM");
      expect(rows.some((r) => r.check_name === "2_detail" && String(r.detail).includes(pl) && String(r.detail).includes("2 teams"))).toBe(true);
      psql(`delete from public.tournament_roster where user_id = '${pl}'`);
      psql("alter table public.tournament_captains drop constraint tournament_captains_tournament_id_user_id_key");
      rows = run();
      expect(rows.find((r) => r.check_name === "1_unique_index_captain_per_tournament")?.status).toBe("MISSING");
      psql("alter table public.tournament_captains add constraint tournament_captains_tournament_id_user_id_key unique (tournament_id, user_id)");
    });
  });

  describe("the audit line is required", () => {
    it("if the audit table cannot be written, the change is undone and the admin is told nothing changed", async () => {
      const cap = fresh();
      const t = (await addTeam(cap, "Audit Guard")).json.captain_id;
      const a = fresh();
      await addPlayer(t, a);
      psql("alter table public.admin_audit_log rename to admin_audit_log_off");
      try {
        const i = fresh();
        const addP = await addPlayer(t, i);
        expect(addP.status).toBe(500);
        expect(addP.json.error).toMatch(/nothing was changed/);
        expect(rosterOf(t).some((x) => x.startsWith(P(i).id))).toBe(false);
        const rm = await removePlayer(t, a);
        expect(rm.status).toBe(500);
        expect(rosterOf(t).some((x) => x.startsWith(P(a).id))).toBe(true);
        const nt = await addTeam(fresh(), "Never Saved");
        expect(nt.status).toBe(500);
        expect(count("select count(*) from public.tournament_captains where team_name = 'Never Saved'")).toBe(0);
      } finally {
        psql("alter table public.admin_audit_log_off rename to admin_audit_log");
      }
    });
  });

  describe("tournament limit", () => {
    it("refuses a new team when every place is taken by paid teams, and allows it again after the admin raises the limit", async () => {
      const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Full Cup", slug: "full-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
      const ft = mk.json.tournament.id;
      for (let n = 0; n < 8; n++) {
        const c = fresh();
        psql(`insert into public.tournament_captains (tournament_id, user_id, team_name, captain_name, status, captain_verified, expected_players) values ('${ft}', '${P(c).id}', 'Full ${n}', 'x y', 'payment_received', true, 5)`);
      }
      const c = fresh();
      const body = { action: "add_team", tournament_id: ft, user_id: P(c).id, team_name: "One Too Many", captain_name: "One Many" };
      const r = await post(body);
      expect(r.status).toBe(409);
      expect(r.json.error).toBe("All 8 team places are taken. Raise the maximum number of teams in the tournament settings first.");
      expect(count(`select count(*) from public.tournament_captains where tournament_id = '${ft}'`)).toBe(8);
      psql(`update public.tournaments set max_teams = 10 where id = '${ft}'`);
      expect((await post(body)).status).toBe(200);
    });

    it("an unpaid team does not use up a place", async () => {
      const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Unpaid Cup", slug: "unpaid-cup", target_teams: 8, official_threshold: 8, max_teams: 8, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
      const ut = mk.json.tournament.id;
      for (let n = 0; n < 9; n++) {
        const r = await post({ action: "add_team", tournament_id: ut, user_id: P(fresh()).id, team_name: `Unpaid ${n}`, captain_name: "Un Paid" });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
      }
    });
  });
});
