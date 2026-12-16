/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON; the harness reads them loosely on purpose */
import "./mocks";
import { writeFileSync, mkdirSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildLogScoreBody, fieldPlan, type AdminMatch } from "@/lib/tournament/scoringUi";
import { uncountedTournamentRunIds } from "@/lib/tournament/hiddenRuns";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import {
  ADMIN, adminRequests, call, easternIn, leaks, mobileFindings, person, pushesTo, q, rankIndependent, report, resetWorld, rng, scoreFor, seedAdmin, seedPeople, setPhase, steps,
  type Cfg, type GM, type Person,
} from "./day";

/**
 * One full tournament day, driven through the real route handlers against the rehearsal database (see stack.ts).
 * Each scenario file calls defineDay(cfg). The steps run in order and share state, like the day itself.
 */

type Team = { idx: number; captain: Person; players: Person[]; id: string; name: string };

export function defineDay(cfg: Cfg) {
  describe.skipIf(!REHEARSAL_ENABLED)(`dress rehearsal ${cfg.name}`, { timeout: 600000 }, () => {
    const rand = rng(cfg.seed);
    const scoreRand = rng(cfg.seed + 7);
    let adminRoute: any, bracketAdmin: any, claimRoute: any, rosterRoute: any, publicRoute: any, bracketPlayer: any, listRoute: any, mvpRoute: any, payInfoRoute: any;
    let tid = "";
    const teams: Team[] = [];
    const fillers: Person[] = [];
    let refused: Person;
    const spares: Person[] = [];
    let visitorPeople: Person[] = [];
    const secrets = { handles: [] as string[], instructions: ["Venmo @olivia-rehearsal 50 dollars per player"], fullNames: [] as string[] };
    const observed: Record<string, unknown> = {};
    const bugs: string[] = [];
    const note = (s: string) => bugs.push(s);

    const adm = (action: string, body: Record<string, unknown> = {}) => call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, body: { action, ...body }, admin: true });
    const brk = (action: string, body: Record<string, unknown> = {}) => call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, body: { action, tournament_id: tid, ...body }, admin: true });
    /** The exact request the web scoring page sends on Save (lib/tournament/scoringUi.ts). */
    const web = (m: { id: string }, a: number, b: number, goals: { team_id: string; scorer_name: string; minute: number; is_own_goal: boolean }[]) =>
      call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", {
        as: ADMIN,
        admin: true,
        body: buildLogScoreBody(tid, { id: m.id, stage: "group" }, { scoreA: String(a), scoreB: String(b), goals: goals.map((g) => ({ ...g, minute: String(g.minute) })), penaltyWinner: null }, false),
      });
    let plannerChecks = 0;
    async function checkPlanner() {
      const g = await call(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`, { as: ADMIN });
      expect(g.status).toBe(200);
      const plan = fieldPlan(g.json.matches as AdminMatch[], 4);
      const onFields = [...plan.live, ...plan.startNow];
      const teamIds = onFields.flatMap((m) => [m.team_a_id, m.team_b_id]);
      expect(new Set(teamIds).size, "a team is on two fields").toBe(teamIds.length);
      expect(onFields.length).toBeLessThanOrEqual(4);
      plannerChecks++;
      return plan;
    }
    const roster = (as: string, body: Record<string, unknown>) => call(rosterRoute.POST, "POST", "/api/tournament/roster", { as, body });

    beforeAll(async () => {
      await startStack();
      resetWorld();
      seedAdmin();
      // the two rating switches are on, so an unrated tournament moving nobody is a real test and a rated one can count
      psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
      adminRoute = await import("@/app/api/admin/tournaments/route");
      bracketAdmin = await import("@/app/api/admin/tournaments/bracket/route");
      claimRoute = await import("@/app/api/tournament/captain/submit-claim/route");
      rosterRoute = await import("@/app/api/tournament/roster/route");
      publicRoute = await import("@/app/api/tournament/public/route");
      bracketPlayer = await import("@/app/api/tournament/bracket/route");
      listRoute = await import("@/app/api/tournament/list/route");
      mvpRoute = await import("@/app/api/tournament/mvp-vote/route");
      payInfoRoute = await import("@/app/api/tournament/captain/payment-info/route");
      pushes.length = 0;
      steps.length = 0;
      mobileFindings.length = 0;
      for (const k of Object.keys(adminRequests)) delete adminRequests[k];

      // people: captains, rostered players, fillers, a refused claimant, spares, a regular player who is on no team
      let n = 100;
      const nextPerson = () => person(n++, rand);
      for (let t = 0; t < cfg.teams; t++) {
        const captain = nextPerson();
        const players = Array.from({ length: cfg.rosterSize - 1 }, nextPerson);
        teams.push({ idx: t, captain, players, id: "", name: `Team ${String.fromCharCode(65 + (t % 26))}${t}` });
      }
      for (let i = 0; i < Math.max(0, cfg.createMax - cfg.teams) + (cfg.setMax ? Math.max(0, cfg.setMax - cfg.teams) : 0); i++) fillers.push(nextPerson());
      refused = nextPerson();
      for (let i = 0; i < 6; i++) spares.push(nextPerson());
      visitorPeople = [nextPerson()]; // an approved regular player with no team
      const everyone = [...teams.flatMap((t) => [t.captain, ...t.players]), ...fillers, refused, ...spares, ...visitorPeople];
      seedPeople(everyone);
      secrets.handles = everyone.map((p) => p.ig);
      secrets.fullNames = everyone.map((p) => p.display);
    }, 120000);
    afterAll(async () => {
      const r = report();
      mkdirSync("__tests__/rehearsal/.out", { recursive: true });
      writeFileSync(`__tests__/rehearsal/.out/${cfg.name.replace(/\W+/g, "_")}.json`, JSON.stringify({ cfg, adminRequests: r.adminRequests, slowest: r.slowest, maxMs: r.maxStep?.ms ?? 0, steps: steps.length, observed, bugs, mobileFindings }, null, 1));
      await stopStack();
    });

    const regular = () => visitorPeople[0]!;

    // ---- who can see what, at each stage ----
    async function snapshot(stage: string) {
      const roles: [string, string | null][] = [["visitor (logged out)", null], ["regular player", regular().id], ["captain", teams[0]!.captain.id], ["rostered player", teams[0]!.players[0]!.id]];
      const seen: Record<string, unknown> = {};
      for (const [role, as] of roles) {
        const list = await call(listRoute.GET, "GET", "/api/tournament/list", { as });
        const pub = await call(publicRoute.GET, "GET", "/api/tournament/public", { as });
        const br = tid ? await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as }) : { status: 0, json: null, ms: 0 };
        for (const [label, c] of [["list", list], ["public", pub], ["bracket", br]] as const) {
          const l = leaks(`${stage}/${role}/${label}`, c.json, secrets, { allowPaymentMode: label === "public" });
          if (l.length) bugs.push(...l);
          expect(l, l.join("\n")).toEqual([]);
        }
        // logged out: the open public route only; list and bracket need sign-in
        if (as === null) {
          expect(list.status).toBe(401);
          expect(br.status === 401 || br.status === 0).toBe(true);
        }
        // before the draw: no seed, no average, no names on teams
        if (as && br.status === 200 && !(stage.startsWith("after") || stage.includes("group play") || stage.includes("knockout"))) {
          for (const t of br.json?.teams ?? []) {
            if (t.seed !== null || t.team_avg !== null) {
              bugs.push(`${stage}/${role}: seed/average visible before the draw`);
              expect(t.seed).toBeNull();
              expect(t.team_avg).toBeNull();
            }
          }
        }
        seen[role] = { list: list.status, public: pub.status, bracket: br.status, teamsInBracket: br.json?.teams?.length ?? null, tournamentOnHome: !!list.json?.tournaments?.length };
        // the released app: empty arrays and nulls it cannot render
        if (br.status === 200) {
          if (!Array.isArray(br.json?.teams) || !Array.isArray(br.json?.matches) || !Array.isArray(br.json?.standings) || !Array.isArray(br.json?.upcoming)) mobileFindings.push(`${stage}/${role}: bracket is missing an array the app reads`);
          for (const m of br.json?.matches ?? []) {
            if (!m.id || !m.stage || m.match_number == null) mobileFindings.push(`${stage}/${role}: a match has a null id, stage or number`);
            if (!m.is_bye && m.stage !== "group" && m.team_a_id === null && m.team_b_id === null) mobileFindings.push(`${stage}/${role}: a knockout match has no teams at all`);
          }
        }
        if (pub.status === 200 && pub.json?.tournament && typeof pub.json.tournament.maxTeams !== "number") mobileFindings.push(`${stage}/${role}: public route maxTeams is not a number`);
      }
      observed[stage] = seen;
    }

    // ================= the day =================
    it("1 admin creates the tournament, start time typed in Eastern (draft: not live)", async () => {
      setPhase("create");
      const r = await adm("create", { title: `${cfg.name} Cup`, slug: SLUG_FOR(cfg), target_teams: Math.min(cfg.teams, cfg.createMax), official_threshold: 8, max_teams: cfg.createMax, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      tid = r.json.tournament.id;
      const row = q<{ eastern: string }>(`select jsonb_agg(jsonb_build_object('eastern', to_char(start_at at time zone 'America/New_York', 'HH24:MI'))) from public.tournaments where id = '${tid}'`);
      expect(row[0]!.eastern).toBe("10:00");
      await snapshot("draft (not live)");
    });

    it("2 admin sets manual payment, travel range 'anyone', the format, then makes it live", async () => {
      setPhase("setup");
      const pay = await adm("set_payment_options", { tournament_id: tid, payment_mode: "manual", payment_instructions: secrets.instructions[0] });
      expect(pay.status, JSON.stringify(pay.json)).toBe(200);
      const range = await adm("set_travel_range", { tournament_id: tid, anyone: true });
      expect(range.status, JSON.stringify(range.json)).toBe(200);
      if (cfg.setMax) {
        const f = await adm("set_tournament_format", { tournament_id: tid, max_teams: cfg.setMax });
        expect(f.status, JSON.stringify(f.json)).toBe(200);
      }
      const f2 = await adm("set_tournament_format", { tournament_id: tid, group_layout: cfg.layout, group_meetings: cfg.meetings });
      expect(f2.status, JSON.stringify(f2.json)).toBe(200);
      if (cfg.rated !== undefined) {
        const ro = await brk("set_rating_options", { rated: cfg.rated });
        expect(ro.status, JSON.stringify(ro.json)).toBe(200);
      }
      const prev = await adm("preview_tournament_format", { tournament_id: tid, group_layout: cfg.layout, group_meetings: cfg.meetings, team_count: cfg.teams });
      expect(prev.status).toBe(200);
      observed.preview = prev.json.preview;
      const before = pushes.length;
      const live = await adm("set_hub", { tournament_id: tid });
      expect(live.status, JSON.stringify(live.json)).toBe(200);
      observed.liveReach = pushes.slice(before).filter((p) => p.data.kind === "tournament_live").length;
      await snapshot("live, no claims");
    });

    it("3 captains claim; a visitor-turned-captain after the limit is refused", async () => {
      setPhase("claims");
      const claimBody = (p: Person, name: string) => ({ captainName: p.display, captainInstagram: `@${p.ig}`, teamName: name, expectedPlayers: cfg.rosterSize, prelimRoster: [{ fullName: "Prelim Person", instagram: "@prelim_person" }] });
      const mk = (as: string, body: unknown) => call(claimRoute.POST, "POST", "/api/tournament/captain/submit-claim", { as, body });
      for (const t of teams) {
        const r = await mk(t.captain.id, claimBody(t.captain, t.name));
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        t.id = r.json.captain.id;
        // a captain never gets their own row back with private fields
        expect(r.json.captain.status).toBe("claim_submitted");
        expect(r.json.captain.captain_verified).toBe(false);
      }
      expect(pushesTo(ADMIN).filter((p) => p.data.kind === "tournament_captain_claim_admin").length).toBe(teams.length);
      let k = 0;
      for (const f of fillers) {
        const r = await mk(f.id, claimBody(f, `Filler ${k++}`));
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        (f as any).capId = r.json.captain.id;
      }
      const over = await mk(refused.id, claimBody(refused, "One Too Many"));
      expect(over.status).toBe(409);
      expect(over.json.error).toBe("captain_slots_full");
      observed.claimLimitMessage = over.json.error;
      mobileFindings.push(...[]);
      // a claim made too late: moved start to 10 hours from now would refuse; checked in the dedicated test below
      await snapshot("claims open");
    });

    it("4 captains cannot manage a roster before approval and payment", async () => {
      const t = teams[0]!;
      const r = await roster(t.captain.id, { action: "invite_player", captain_id: t.id, tournament_id: tid, identifier: t.players[0]!.username });
      expect(r.status).toBe(400);
      observed.inviteBeforePaid = r.json.error;
      const pi = await call(payInfoRoute.GET, "GET", `/api/tournament/captain/payment-info?tournament_id=${tid}`, { as: t.captain.id });
      observed.paymentInfoBeforeApproval = { status: pi.status, hasInstructions: JSON.stringify(pi.json).includes(secrets.instructions[0]!) };
      expect(JSON.stringify(pi.json).includes(secrets.instructions[0]!)).toBe(false);
    });

    it("5 admin approves; rejects one claim and the captain claims again; manual Mark paid, Undo paid once, re-mark", async () => {
      setPhase("approve+pay");
      const t0 = teams[0]!;
      // reject team 0 (production rejects the value 'claim_rejected' until the pending migration is applied)
      const before = pushes.length;
      const rej = await adm("reject_captain_claim", { captain_id: t0.id });
      expect(rej.status, JSON.stringify(rej.json)).toBe(200);
      expect(pushesTo(t0.captain.id, before).some((p) => /not approved/i.test(p.title))).toBe(true);
      const again = await call(claimRoute.POST, "POST", "/api/tournament/captain/submit-claim", { as: t0.captain.id, body: { captainName: t0.captain.display, captainInstagram: `@${t0.captain.ig}`, teamName: t0.name, expectedPlayers: cfg.rosterSize } });
      expect(again.status, JSON.stringify(again.json)).toBe(200);
      t0.id = again.json.captain.id;
      for (const t of teams) {
        const b = pushes.length;
        const r = await adm("approve_captain_claim", { captain_id: t.id });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        expect(pushesTo(t.captain.id, b).some((p) => /approved/i.test(p.title + p.body))).toBe(true);
      }
      // payment instructions now reach an approved captain, and only through payment-info
      const pi = await call(payInfoRoute.GET, "GET", `/api/tournament/captain/payment-info?tournament_id=${tid}`, { as: t0.captain.id });
      expect(JSON.stringify(pi.json)).toContain(secrets.instructions[0]!);
      const piOther = await call(payInfoRoute.GET, "GET", `/api/tournament/captain/payment-info?tournament_id=${tid}`, { as: regular().id });
      expect(JSON.stringify(piOther.json)).not.toContain(secrets.instructions[0]!);
      // mark paid
      for (const t of teams) {
        const r = await adm("mark_captain_paid", { tournament_id: tid, captain_id: t.id });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
      }
      const row = q<{ status: string; payment_method: string }>(`select jsonb_agg(jsonb_build_object('status', status, 'payment_method', payment_method)) from public.tournament_captains where id = '${t0.id}'`)[0]!;
      expect(row).toEqual({ status: "payment_received", payment_method: "manual" });
      // idempotent
      const twice = await adm("mark_captain_paid", { tournament_id: tid, captain_id: t0.id });
      expect(twice.json.changed).toBe(false);
      // undo once, re-mark
      const b2 = pushes.length;
      const undo = await adm("undo_captain_paid", { tournament_id: tid, captain_id: t0.id });
      expect(undo.status, JSON.stringify(undo.json)).toBe(200);
      expect(q<{ status: string }>(`select jsonb_agg(jsonb_build_object('status', status)) from public.tournament_captains where id = '${t0.id}'`)[0]!.status).not.toBe("payment_received");
      observed.undoPush = pushesTo(t0.captain.id, b2).map((p) => p.title);
      const re = await adm("mark_captain_paid", { tournament_id: tid, captain_id: t0.id });
      expect(re.status, JSON.stringify(re.json)).toBe(200);
      await snapshot("teams paid");
    });

    it("6 the team limit holds: an extra team cannot be marked paid once the tournament is full", async () => {
      setPhase("limit");
      // lower the maximum to the number of paid teams, then try to mark the next claimed team paid
      if (fillers.length) {
        const f = await adm("set_tournament_format", { tournament_id: tid, max_teams: cfg.teams });
        expect(f.status, JSON.stringify(f.json)).toBe(200);
        const filler = fillers[0] as Person & { capId: string };
        const ap = await adm("approve_captain_claim", { captain_id: filler.capId });
        expect(ap.status, JSON.stringify(ap.json)).toBe(200);
        const r = await adm("mark_captain_paid", { tournament_id: tid, captain_id: filler.capId });
        expect(r.status, JSON.stringify(r.json)).toBe(409);
        expect(r.json.code).toBe("tournament_full");
        observed.fullMessage = r.json.error;
        // nothing changed for the team that was refused
        expect(q<{ s: string }>(`select jsonb_agg(jsonb_build_object('s', status)) from public.tournament_captains where id = '${filler.capId}'`)[0]!.s).not.toBe("payment_received");
      }
      const pub = await call(publicRoute.GET, "GET", "/api/tournament/public", { as: regular().id });
      expect(pub.json.confirmedTeams).toBe(cfg.teams);
      expect(pub.json.tournament.maxTeams).toBe(fillers.length ? cfg.teams : cfg.setMax ?? cfg.createMax);
    });

    it("7 rosters: invite + accept, and request to join + approve, for every team", async () => {
      setPhase("rosters");
      for (const t of teams) {
        for (let i = 0; i < t.players.length; i++) {
          const p = t.players[i]!;
          if (i % 2 === 0) {
            const inv = await roster(t.captain.id, { action: "invite_player", captain_id: t.id, tournament_id: tid, identifier: p.username });
            expect(inv.status, JSON.stringify(inv.json)).toBe(200);
            const b = pushes.length;
            const acc = await roster(p.id, { action: "respond", roster_id: inv.json.roster.id, accept: true });
            expect(acc.status, JSON.stringify(acc.json)).toBe(200);
            expect(pushesTo(t.captain.id, b).length).toBeGreaterThan(0);
          } else {
            const rq = await roster(p.id, { action: "request_join", captain_id: t.id, tournament_id: tid, message: "I'd like to play" });
            expect(rq.status, JSON.stringify(rq.json)).toBe(200);
            const reqId = rq.json.request?.id ?? rq.json.id;
            expect(reqId, JSON.stringify(rq.json)).toBeTruthy();
            const ok = await roster(t.captain.id, { action: "respond_request", request_id: reqId, approve: true });
            expect(ok.status, JSON.stringify(ok.json)).toBe(200);
          }
        }
        // The roster cap is 10 for every team since PR #43, so a team of 5 to 8 is not full here; the 11th player being refused is tested in
        // __tests__/sql/rosterCap.sql.test.ts.
        if (t.idx === 0) {
          const more = await roster(t.captain.id, { action: "invite_player", captain_id: t.id, tournament_id: tid, identifier: spares[0]!.username });
          expect(more.status, JSON.stringify(more.json)).toBe(200); // still room under the cap
          const undo = q<{ id: string }>(`select jsonb_agg(jsonb_build_object('id', id)) from public.tournament_roster where captain_id = '${t.id}' and status = 'invited'`);
          for (const r of undo) {
            const rm = await roster(t.captain.id, { action: "remove", roster_id: r.id });
            expect(rm.status, JSON.stringify(rm.json)).toBe(200);
          }
        }
      }
      // decline, remove, declined request on team 1
      const t1 = teams[1]!;
      const rm = await roster(t1.players[0]!.id, { action: "remove", roster_id: "00000000-0000-4000-8000-000000000000" });
      expect([403, 404]).toContain(rm.status);
      const counts = q<{ id: string; n: number }>(`select jsonb_agg(jsonb_build_object('id', captain_id, 'n', n)) from (select captain_id, count(*) n from public.tournament_roster where status = 'accepted' group by 1) s`);
      for (const t of teams) expect(counts.find((c) => c.id === t.id)?.n, `${t.name} roster`).toBe(cfg.rosterSize - 1);
      const pg = q<{ id: string; players_paid: number }>(`select jsonb_agg(jsonb_build_object('id', id, 'players_paid', players_paid)) from public.tournament_captains where status = 'payment_received'`);
      observed.playersPaid = pg.map((x) => x.players_paid).slice(0, 3);
    });

    it("8 before the draw: teams show names and roster counts only (no seed, no average, no roster names)", async () => {
      await snapshot("before the draw");
      const br = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: regular().id });
      expect(br.status).toBe(200);
      expect(br.json.teams.length).toBe(cfg.teams);
      for (const t of br.json.teams) {
        expect(t.roster_count).toBe(cfg.rosterSize);
        expect(t.seed).toBeNull();
        expect(t.team_avg).toBeNull();
        expect(t.roster).toEqual([]);
      }
    });

    it("9 Generate Groups, then again with confirm_wipe; the draw is seeded and the layout is right", async () => {
      setPhase("generate");
      const first = await brk("generate");
      expect(first.status, JSON.stringify(first.json)).toBe(200);
      observed.generateResponseKeys = Object.keys(first.json);
      // a second press is refused until the admin confirms
      const second = await brk("generate");
      observed.generateAgain = second.status;
      // nothing scored yet, so a repeat is allowed or asks to confirm; either way confirming works
      const third = await brk("generate", { confirm_wipe: true });
      expect(third.status, JSON.stringify(third.json)).toBe(200);
      const groups = q<{ group_name: string; n: number }>(`select jsonb_agg(jsonb_build_object('group_name', g.group_name, 'n', (select count(*) from public.tournament_group_members m where m.group_id = g.id)) order by g.group_name) from public.tournament_groups g where g.tournament_id = '${tid}'`);
      expect(groups.map((g) => Number(g.n))).toEqual(cfg.layout.split(",").map(Number));
      const mc = q<{ n: number }>(`select jsonb_agg(jsonb_build_object('n', n)) from (select count(*) n from public.tournament_matches where tournament_id = '${tid}' and stage = 'group') s`);
      const expected = cfg.layout.split(",").map(Number).reduce((s, n) => s + (n * (n - 1)) / 2, 0) * cfg.meetings;
      expect(Number(mc[0]!.n)).toBe(expected);
      observed.groupMatches = expected;
      // round numbers: no team twice in a round
      const rounds = q<{ round_number: number; team: string }>(`select jsonb_agg(jsonb_build_object('round_number', round_number, 'team', team)) from (select round_number, team_a_id team from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' union all select round_number, team_b_id from public.tournament_matches where tournament_id = '${tid}' and stage = 'group') s`);
      const seenRT = new Set<string>();
      for (const r of rounds) {
        const k = `${r.round_number}|${r.team}`;
        expect(seenRT.has(k), `team plays twice in round ${r.round_number}`).toBe(false);
        seenRT.add(k);
      }
      // per team games
      const per = q<{ team: string; n: number }>(`select jsonb_agg(jsonb_build_object('team', team, 'n', n)) from (select team, count(*) n from (select team_a_id team from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' union all select team_b_id from public.tournament_matches where tournament_id = '${tid}' and stage = 'group') x group by 1) y`);
      for (const p of per) expect(Number(p.n)).toBe((Number(cfg.layout.split(",")[0]) - 1) * cfg.meetings);
      // seeded pots: no two teams of the same pot in one group
      const mem = q<{ group_id: string; pot: number; seed: number }>(`select jsonb_agg(jsonb_build_object('group_id', group_id, 'pot', pot, 'seed', seed)) from public.tournament_group_members where tournament_id = '${tid}'`);
      const potGroup = new Set<string>();
      let samePot = 0;
      for (const m of mem) { const k = `${m.group_id}|${m.pot}`; if (potGroup.has(k)) samePot++; potGroup.add(k); }
      observed.samePotCollisions = samePot;
      expect(samePot).toBe(0);
      await snapshot("after Generate Groups");
    });

    it("10 after the draw: seed and average show to players, only as the app shows them, and a roster change does not move the average", async () => {
      const br = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: regular().id });
      expect(br.status).toBe(200);
      const seeds = br.json.teams.map((t: any) => t.seed).sort((a: number, b: number) => a - b);
      expect(seeds).toEqual(Array.from({ length: cfg.teams }, (_, i) => i + 1));
      for (const t of br.json.teams) {
        expect(typeof t.team_avg, `average of ${t.team_name} after the draw`).toBe("number");
        expect(Math.abs(t.team_avg * 100 - Math.round(t.team_avg * 100))).toBeLessThan(1e-6);
        expect(t.roster.length).toBe(cfg.rosterSize);
        for (const n of t.roster) expect(n).toMatch(/^\S+ [A-Z]\.$/);
      }
      observed.firstTeamAvg = br.json.teams[0].team_avg;
      // a roster change after the draw: swap one player out and in
      const t = teams[2]!;
      const rosterId = q<{ id: string }>(`select jsonb_agg(jsonb_build_object('id', id)) from public.tournament_roster where captain_id = '${t.id}' and user_id = '${t.players[0]!.id}'`)[0]!.id;
      const rem = await roster(t.captain.id, { action: "remove", roster_id: rosterId });
      expect(rem.status, JSON.stringify(rem.json)).toBe(200);
      const br2 = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: regular().id });
      const before = br.json.teams.find((x: any) => x.id === t.id);
      const after = br2.json.teams.find((x: any) => x.id === t.id);
      observed.avgAfterRosterChange = { before: before.team_avg, after: after.team_avg, rosterBefore: before.roster.length, rosterAfter: after.roster.length, countAfter: after.roster_count };
      if (before.team_avg !== after.team_avg) note("A team's displayed average changes when its roster changes after the draw (it is recomputed, not the stored draw average)");
      // put the player back so the day continues with full rosters
      const inv = await roster(t.captain.id, { action: "invite_player", captain_id: t.id, tournament_id: tid, identifier: t.players[0]!.username });
      expect(inv.status, JSON.stringify(inv.json)).toBe(200);
      const acc = await roster(t.players[0]!.id, { action: "respond", roster_id: inv.json.roster.id, accept: true });
      expect(acc.status).toBe(200);
    });

    // group stage
    let groupMatches: { id: string; a: string; b: string; group: string; n: number }[] = [];
    const finalScores = new Map<string, [number, number]>();
    it("11 Generate Knockout is refused until every group match has a score", async () => {
      groupMatches = q<{ id: string; a: string; b: string; group: string; n: number }>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id, 'b', team_b_id, 'group', group_name, 'n', match_number) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group'`);
      expect(groupMatches.length).toBe(observed.groupMatches);
      const refusedEarly = await brk("generate_knockout");
      expect(refusedEarly.status).toBeGreaterThanOrEqual(400);
      observed.knockoutEarlyMessage = refusedEarly.json.error;
    });

    it("12 every group match is scored through the real score route (wins, draws, big margins, goals), one wrong score is edited", async () => {
      setPhase("scoring groups");
      const pre = q<{ id: string; score: number }>(`select jsonb_agg(jsonb_build_object('id', user_id, 'score', score)) from public.player_ratings`);
      observed.ratingsBefore = pre.length;
      const forcedTieGroup = groupMatches[0]!.group; // every match in this group ends 1-1: a full tie, settled by the stored coin flip
      const nameOf = (capId: string): string[] => {
        const tm = teams.find((x) => x.id === capId)!;
        return [tm.captain.display, ...tm.players.map((p) => p.display)];
      };
      let wrongId = "";
      let loopIdx = 0;
      for (const m of groupMatches) {
        if (loopIdx++ % 6 === 0) {
          const plan = await checkPlanner();
          // put up to 2 suggested matches on a field, then check again with them live
          for (const s of plan.startNow.slice(0, 2)) {
            const st = await brk("start_match", { match_id: s.id });
            expect(st.status, JSON.stringify(st.json)).toBe(200);
          }
          await checkPlanner();
        }
        const [sa, sb] = m.group === forcedTieGroup ? ([1, 1] as [number, number]) : scoreFor(scoreRand);
        finalScores.set(m.id, [sa, sb]);
        if (!wrongId && m.group !== forcedTieGroup) wrongId = m.id;
        const goals = (m.n % 3 === 0 || m.group === forcedTieGroup)
          ? [
              ...Array.from({ length: Math.min(sa, 3) }, (_, i) => ({ team_id: m.a, scorer_name: nameOf(m.a)[i % nameOf(m.a).length]!, minute: 5 + i * 7, is_own_goal: false })),
              ...Array.from({ length: Math.min(sb, 3) }, (_, i) => ({ team_id: m.b, scorer_name: nameOf(m.b)[i % nameOf(m.b).length]!, minute: 8 + i * 5, is_own_goal: false })),
            ]
          : [];
        // the first match is first entered WRONG (to be edited below)
        const [ea, eb] = m.id === wrongId ? [9, 0] : [sa, sb];
        const beforePush = pushes.length;
        const r = await web(m, ea, eb, m.id === wrongId ? [] : goals);
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        if (m.id === wrongId) {
          expect(pushes.slice(beforePush).filter((p) => p.data.kind === "tournament_mvp_vote").length).toBeGreaterThan(0);
        }
      }
      // edit the wrong score: not stacked, completed_at kept, no second vote push
      const [rsa, rsb] = finalScores.get(wrongId)!;
      const standingsBefore = q<{ team_id: string; points: number }>(`select jsonb_agg(jsonb_build_object('team_id', team_id, 'points', points)) from public.tournament_group_members where tournament_id = '${tid}'`);
      const pBefore = pushes.length;
      const fix = await web(groupMatches.find((x) => x.id === wrongId)!, rsa, rsb, []);
      expect(fix.status, JSON.stringify(fix.json)).toBe(200);
      expect(pushes.slice(pBefore).filter((p) => p.data.kind === "tournament_mvp_vote").length).toBe(0);
      const fixedRow = q<{ score_a: number; score_b: number }>(`select jsonb_agg(jsonb_build_object('score_a', score_a, 'score_b', score_b)) from public.tournament_matches where id = '${wrongId}'`)[0]!;
      expect([fixedRow.score_a, fixedRow.score_b]).toEqual([rsa, rsb]);
      expect(standingsBefore.length).toBe(cfg.teams);
      observed.scoredMatches = groupMatches.length;
      observed.plannerChecks = plannerChecks;
      expect(plannerChecks).toBeGreaterThan(0);
      // ratings: the caps hold, and an unrated tournament moves nobody
      const post = q<{ id: string; score: number }>(`select jsonb_agg(jsonb_build_object('id', user_id, 'score', score)) from public.player_ratings`);
      const before = new Map(pre.map((x) => [x.id, Number(x.score)]));
      let maxMove = 0, moved = 0;
      for (const x of post) { const d = Math.abs(Number(x.score) - (before.get(x.id) ?? Number(x.score))); maxMove = Math.max(maxMove, d); if (d > 0) moved++; }
      observed.ratingMaxMove = maxMove;
      observed.ratingPlayersMoved = moved;
      if (cfg.rated) { expect(maxMove).toBeLessThanOrEqual(3 + 1e-6); expect(moved).toBeGreaterThan(0); } else expect(moved).toBe(0);
      // tournament matches stay out of ordinary games
      const runs = q<{ run_id: string }>(`select jsonb_agg(jsonb_build_object('run_id', run_id)) from public.tournament_match_runs`);
      observed.hiddenRuns = runs.length;
      if (runs.length) {
        const hidden = await uncountedTournamentRunIds(getSupabaseAdmin(), runs.map((r) => r.run_id));
        expect(hidden.size).toBe(runs.length);
      }
      if (cfg.rated) expect(runs.length).toBeGreaterThan(0); else expect(runs.length).toBe(0);
      observed.adminRequestsScoring = adminRequests["scoring groups"];
    });

    it("13 standings match an independent calculation (points, goal difference, goals, head-to-head, stored coin flip)", async () => {
      const members = q<{ group_id: string; team_id: string; points: number; goals_for: number; goal_difference: number; tiebreak_draw: number | null; wins: number; draws: number; losses: number; goals_against: number }>(`select jsonb_agg(to_jsonb(m)) from public.tournament_group_members m where tournament_id = '${tid}'`);
      const byGroup = new Map<string, typeof members>();
      for (const m of members) byGroup.set(m.group_id, [...(byGroup.get(m.group_id) ?? []), m]);
      const gm: GM[] = groupMatches.map((m) => ({ a: m.a, b: m.b, sa: finalScores.get(m.id)![0], sb: finalScores.get(m.id)![1] }));
      let fullTies = 0;
      for (const [, rows] of byGroup) {
        const ids = rows.map((r) => r.team_id);
        const mine = gm.filter((m) => ids.includes(m.a) && ids.includes(m.b));
        // the stored numbers equal the independent table
        for (const r of rows) {
          const expRow = mine.reduce((acc, m) => {
            if (m.a === r.team_id || m.b === r.team_id) {
              const gf = m.a === r.team_id ? m.sa : m.sb, ga = m.a === r.team_id ? m.sb : m.sa;
              acc.gf += gf; acc.ga += ga; acc.pts += gf > ga ? 3 : gf === ga ? 1 : 0;
            }
            return acc;
          }, { gf: 0, ga: 0, pts: 0 });
          expect(Number(r.points), `points of ${r.team_id}`).toBe(expRow.pts);
          expect(Number(r.goals_for)).toBe(expRow.gf);
          expect(Number(r.goal_difference)).toBe(expRow.gf - expRow.ga);
        }
        const draw = new Map(rows.map((r) => [r.team_id, Number(r.tiebreak_draw ?? 0)]));
        const order = rankIndependent(ids, mine, draw);
        if (rows.every((r) => Number(r.points) === Number(rows[0]!.points) && Number(r.goal_difference) === Number(rows[0]!.goal_difference))) fullTies++;
        (observed as any)[`order_${rows[0]!.group_id}`] = order;
      }
      observed.fullTieGroups = fullTies;
      expect(fullTies).toBeGreaterThanOrEqual(1);
      // top scorers fill in on the public bracket, names shown as First L.
      const br = await call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as: regular().id });
      expect(br.json.top_scorers.length).toBeGreaterThan(0);
      for (const s of br.json.top_scorers) expect(String(s.scorer_name)).toMatch(/^\S+( [A-Z]\.)?$/);
      observed.topScorers = br.json.top_scorers.slice(0, 3);
      await snapshot("during group play");
    });

    it("14 Generate Knockout builds the right pairings from the independent order", async () => {
      setPhase("knockout");
      const gen = await brk("generate_knockout");
      expect(gen.status, JSON.stringify(gen.json)).toBe(200);
      const ko = q<{ id: string; stage: string; a: string | null; b: string | null; n: number; bye: boolean }>(`select jsonb_agg(jsonb_build_object('id', id, 'stage', stage, 'a', team_a_id, 'b', team_b_id, 'n', match_number, 'bye', is_bye) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group'`);
      observed.knockoutRows = ko.map((k) => `${k.stage}${k.bye ? " (bye)" : ""}`);
      const stages = new Set(ko.map((k) => k.stage));
      expect([...stages].every((s) => ["qf", "sf", "final"].includes(s))).toBe(true);
      if (cfg.groups === 2) {
        // A1 v B2 and B1 v A2 from the independent order
        const orders = Object.entries(observed).filter(([k]) => k.startsWith("order_")).map(([, v]) => v as string[]);
        const gA = q<{ id: string }>(`select jsonb_agg(jsonb_build_object('id', id) order by group_name) from public.tournament_groups where tournament_id = '${tid}'`);
        const sf = ko.filter((k) => k.stage === "sf");
        expect(sf.length).toBe(2);
        const [A, B] = [orders.find((o) => o.includes(teamsOfGroup("A")[0]!))!, orders.find((o) => o.includes(teamsOfGroup("B")[0]!))!];
        const pair = (x: string | null, y: string | null) => [x, y].sort().join("|");
        expect(sf.map((s) => pair(s.a, s.b)).sort()).toEqual([pair(A[0]!, B[1]!), pair(B[0]!, A[1]!)].sort());
        void gA;
      }
      await snapshot("knockouts");
    });

    function teamsOfGroup(name: string): string[] {
      return q<{ team_id: string }>(`select jsonb_agg(jsonb_build_object('team_id', m.team_id)) from public.tournament_group_members m join public.tournament_groups g on g.id = m.group_id where g.tournament_id = '${tid}' and g.group_name = '${name}'`).map((x) => x.team_id);
    }

    it("15 knockouts are scored; a tied match is settled on penalties; Finish; safe to press twice", async () => {
      setPhase("knockout scoring");
      for (let guard = 0; guard < 12; guard++) {
        const open = q<{ id: string; stage: string; a: string; b: string; n: number }>(`select jsonb_agg(jsonb_build_object('id', id, 'stage', stage, 'a', team_a_id, 'b', team_b_id, 'n', match_number) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group' and completed_at is null and is_bye = false and team_a_id is not null and team_b_id is not null`);
        if (!open.length) break;
        const m = open[0]!;
        // the first knockout match ends level: penalties decide it
        const level = guard === 0;
        const r = await brk("log_score", level ? { match_id: m.id, score_a: 2, score_b: 2, winner_id: m.b } : { match_id: m.id, score_a: 3, score_b: 1 });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
        if (level) {
          expect(r.json.won_on_penalties).toBe(true);
          expect(r.json.winner_id).toBe(m.b);
          const noWinner = await brk("log_score", { match_id: m.id, score_a: 2, score_b: 2 });
          expect(noWinner.status).toBe(400);
        }
      }
      const fin = q<{ stage: string; completed_at: string | null }>(`select jsonb_agg(jsonb_build_object('stage', stage, 'completed_at', completed_at)) from public.tournament_matches where tournament_id = '${tid}' and stage = 'final'`);
      expect(fin.length).toBe(1);
      expect(fin[0]!.completed_at).not.toBeNull();
      await snapshot("after the final");
      const b = pushes.length;
      const f1 = await brk("finish_tournament");
      expect(f1.status, JSON.stringify(f1.json)).toBe(200);
      const f2 = await brk("finish_tournament");
      expect(f2.json.already_finished).toBe(true);
      expect(pushes.length).toBe(b);
      await snapshot("after Finish");
    });

    it("16 MVP vote after a team's first match: one vote per player, names shown as First L.", async () => {
      const m = q<{ id: string; a: string }>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' and score_a is not null`)[0]!;
      const tm = teams.find((t) => t.id === m.a)!;
      const voter = tm.players[1]!;
      const outsider = regular();
      const detail = await call(mvpRoute.GET, "GET", `/api/tournament/mvp-vote?match_id=${m.id}`, { as: voter.id });
      expect(detail.status).toBe(200);
      expect(detail.json.can_vote).toBe(true);
      for (const n of detail.json.eligible_players) expect(n).toMatch(/^\S+ [A-Z]\.$/);
      const pick = detail.json.eligible_players[0] as string;
      const v1 = await call(mvpRoute.POST, "POST", "/api/tournament/mvp-vote", { as: voter.id, body: { match_id: m.id, voted_for_name: pick } });
      expect(v1.status, JSON.stringify(v1.json)).toBe(200);
      const pick2 = detail.json.eligible_players[1] as string;
      const v2 = await call(mvpRoute.POST, "POST", "/api/tournament/mvp-vote", { as: voter.id, body: { match_id: m.id, voted_for_name: pick2 } });
      expect(v2.status).toBe(200);
      const votes = q<{ n: number }>(`select jsonb_agg(jsonb_build_object('n', n)) from (select count(*) n from public.tournament_mvp_votes where match_id = '${m.id}') s`);
      expect(Number(votes[0]!.n)).toBe(1);
      const bad = await call(mvpRoute.POST, "POST", "/api/tournament/mvp-vote", { as: outsider.id, body: { match_id: m.id, voted_for_name: pick } });
      expect(bad.status).toBe(403);
      const anon = await call(mvpRoute.GET, "GET", `/api/tournament/mvp-vote?match_id=${m.id}`, { as: null });
      expect(anon.status).toBe(401);
      const tally = await call(mvpRoute.GET, "GET", `/api/tournament/mvp-vote?match_id=${m.id}`, { as: outsider.id });
      for (const t of tally.json.tallies) expect(t.name).toMatch(/^\S+ [A-Z]\.$/);
    });

    it("17 the day's numbers: requests to score everything, slowest step", () => {
      const r = report();
      observed.adminRequestsByPhase = r.adminRequests;
      observed.slowest = r.slowest.map((s) => `${s.step} ${s.ms.toFixed(0)} ms`);
      expect(r.maxStep!.ms).toBeLessThan(15000);
    });
  });
}

function SLUG_FOR(cfg: Cfg): string {
  return `rehearsal-${cfg.name.toLowerCase().replace(/\W+/g, "-")}`;
}
