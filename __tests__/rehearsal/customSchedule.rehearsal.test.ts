/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON; the harness reads them loosely on purpose */
import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FROST_CUP_SCHEDULE, FROST_CUP_TEAMS } from "../fixtures/frostCupSchedule";
import { buildLogScoreBody, matchPlace, sectionsForScoring, type AdminMatch } from "@/lib/tournament/scoringUi";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import { ADMIN, call, easternIn, person, q, resetWorld, rng, scoreFor, seedAdmin, seedPeople, type Person } from "./day";

/**
 * Edges of the custom schedule and the tiebreaker setting, with the real routes on real Postgres: a test tournament pushes nothing, a rated
 * tournament takes its rating effect back when the schedule is replaced, the database update not applied yet (columns missing) never breaks the
 * day, and the admin screen's reply only ever gains fields.
 */
describe.skipIf(!REHEARSAL_ENABLED)("custom schedule edges (real Postgres)", { timeout: 300000 }, () => {
  let adminRoute: any, bracketAdmin: any, toolsRoute: any;
  let tid = "";
  const rand = rng(77);
  const captains: Person[] = [];
  const players: Person[][] = [];
  const teamId = new Map<string, string>();
  const adm = (action: string, body: Record<string, unknown> = {}) => call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, body: { action, ...body }, admin: true });
  const brk = (action: string, body: Record<string, unknown> = {}) => call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, body: { action, tournament_id: tid, ...body }, admin: true });
  const importNow = (extra: Record<string, unknown> = {}) => adm("import_group_schedule", { tournament_id: tid, text: FROST_CUP_SCHEDULE, ...extra });
  const count = (sql: string) => Number(psql(sql)[0]);
  const adminBracket = () => call(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`, { as: ADMIN });
  const reloadSchema = async () => {
    psql("notify pgrst, 'reload schema'");
    await new Promise((r) => setTimeout(r, 900));
  };
  const matches = () => q<{ id: string; a: string; b: string }>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id, 'b', team_b_id) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group'`);
  const score = (m: { id: string }, a: number, b: number) =>
    call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: buildLogScoreBody(tid, { id: m.id, stage: "group" }, { scoreA: String(a), scoreB: String(b), goals: [], penaltyWinner: null }, false) });

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    bracketAdmin = await import("@/app/api/admin/tournaments/bracket/route");
    toolsRoute = await import("@/app/api/admin/tournaments/team-tools/route");
    let n = 1200;
    for (let t = 0; t < 11; t++) {
      captains.push(person(n++, rand));
      players.push(Array.from({ length: 4 }, () => person(n++, rand)));
    }
    seedPeople([...captains, ...players.flat()]);
    const mk = await adm("create", { title: "Edge Cup", slug: "edge-cup", target_teams: 11, official_threshold: 8, max_teams: 12, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    tid = mk.json.tournament.id;
    await adm("set_payment_options", { tournament_id: tid, payment_mode: "manual", payment_instructions: "Venmo" });
    for (let t = 0; t < 11; t++) {
      const add = await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_team", tournament_id: tid, user_id: captains[t]!.id, team_name: FROST_CUP_TEAMS[t], captain_name: captains[t]!.display } });
      expect(add.status, JSON.stringify(add.json)).toBe(200);
      teamId.set(FROST_CUP_TEAMS[t]!, add.json.captain_id);
      for (const p of players[t]!) expect((await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_player", captain_id: add.json.captain_id, user_id: p.id } })).status).toBe(200);
      expect((await adm("mark_captain_paid", { tournament_id: tid, captain_id: add.json.captain_id })).status).toBe(200);
    }
    await adm("set_hub", { tournament_id: tid });
    pushes.length = 0;
  }, 120000);
  afterAll(async () => {
    psql("alter table public.tournament_matches add column if not exists field_number integer; alter table public.tournaments add column if not exists tiebreak_rule text;");
    await stopStack();
  });

  it("a test tournament (slug starts with test-) never pushes, even when the admin asks to tell the teams", async () => {
    psql(`update public.tournaments set slug = 'test-edge-cup' where id = '${tid}'`);
    const before = pushes.length;
    const r = await importNow({ notify: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(pushes.slice(before).filter((p) => p.data.kind === "tournament_bracket_generated")).toEqual([]);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(33);
    psql(`update public.tournaments set slug = 'edge-cup' where id = '${tid}'`);
  });

  it("a rated tournament: an imported match counts, and replacing the schedule takes its rating effect back out first", async () => {
    expect((await brk("set_rating_options", { rated: true })).status).toBe(200);
    const ms = matches();
    expect((await score(ms[0]!, 3, 1)).status).toBe(200);
    const runs = count(`select count(*) from public.tournament_match_runs`);
    expect(runs).toBeGreaterThan(0);
    // no confirm: nothing changes
    expect((await importNow()).status).toBe(409);
    expect(count(`select count(*) from public.tournament_match_runs`)).toBe(runs);
    expect((await importNow({ confirm_wipe: true })).status).toBe(200);
    expect(count(`select count(*) from public.tournament_match_runs`)).toBe(0);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and completed_at is not null`)).toBe(0);
    expect((await brk("set_rating_options", { rated: false })).status).toBe(200);
  });

  it("the admin screen's reply only gains fields: everything it had is still there", async () => {
    const g = await adminBracket();
    expect(g.status).toBe(200);
    for (const k of ["teams", "matches", "tournament_status", "standings", "roster_players", "match_goals", "rating_options", "match_ratings"]) expect(g.json, k).toHaveProperty(k);
    expect(g.json.tiebreak_rule).toBe("standard");
    expect(Array.isArray(g.json.standings_ranked)).toBe(true);
    expect(g.json.matches[0]).toMatchObject({ stage: "group", group_name: "A", match_number: 1, round_number: 1, field_number: 1 });
  });

  it("the database update not applied yet: no field column. The import still works, saves the time and slot, and says the field was not saved", async () => {
    psql("alter table public.tournament_matches drop column field_number");
    await reloadSchema();
    const r = await importNow({ confirm_wipe: true });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ field_numbers_saved: false, slots_saved: true });
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' and round_number is not null and scheduled_at is not null`)).toBe(33);
    const g = await adminBracket();
    const sections = sectionsForScoring(g.json.matches as AdminMatch[]);
    expect(sections[0]!.rounds[0]!.label).toBe("Slot 1 · 10:00 AM");
    expect(matchPlace(g.json.matches[0])).toBe("10:00 AM"); // no field shown, none invented
    expect(r.json.report.summary.matches).toBe(33);
  });

  it("no tiebreak column: saving the Frost Cup rule is refused with a plain sentence that names the file; everything else keeps working on the standard rules, and one table still makes a 6-team knockout", async () => {
    psql("alter table public.tournaments drop column tiebreak_rule");
    await reloadSchema();
    const set = await adm("set_tiebreak_rule", { tournament_id: tid, rule: "frost_cup" });
    expect(set.status).toBe(503);
    expect(set.json.code).toBe("needs_migration");
    expect(set.json.error).toContain("20261220000000_tournament_custom_schedule.sql");
    const g = await adminBracket();
    expect(g.status).toBe(200);
    expect(g.json.tiebreak_rule).toBe("standard");
    // play the whole table, then the knockout comes from the standard order
    const ms = matches();
    const r = rng(5);
    const results = ms.map(() => scoreFor(r));
    for (let i = 0; i < ms.length; i++) expect((await score(ms[i]!, results[i]![0], results[i]![1])).status).toBe(200);
    const gen = await brk("generate_knockout");
    expect(gen.status, JSON.stringify(gen.json)).toBe(200);
    const ko = q<{ a: string; b: string | null; bye: boolean }>(`select jsonb_agg(jsonb_build_object('a', team_a_id, 'b', team_b_id, 'bye', is_bye) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'qf'`);
    expect(ko.map((k) => k.bye)).toEqual([true, false, true, false]);
    const members = q<{ team_id: string; points: number; goal_difference: number; goals_for: number; tiebreak_draw: number }>(`select jsonb_agg(to_jsonb(m)) from public.tournament_group_members m where tournament_id = '${tid}'`);
    const std = [...members].sort((x, y) => y.points - x.points || y.goal_difference - x.goal_difference || y.goals_for - x.goals_for);
    // the standard order, apart from a full tie which the stored draw settles: the six who go through are the top six by points, goal difference, goals
    const six = new Set(ko.flatMap((k) => [k.a, k.b]).filter(Boolean));
    expect(six.size).toBe(6);
    const cutoff = std[5]!;
    for (const t of six) {
      const m = members.find((x) => x.team_id === t)!;
      expect(m.points > cutoff.points || (m.points === cutoff.points && (m.goal_difference > cutoff.goal_difference || (m.goal_difference === cutoff.goal_difference && m.goals_for >= cutoff.goals_for)))).toBe(true);
    }
    psql("alter table public.tournaments add column tiebreak_rule text; alter table public.tournament_matches add column field_number integer;");
    await reloadSchema();
  });
});
