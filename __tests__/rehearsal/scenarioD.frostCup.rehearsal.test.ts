/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON; the harness reads them loosely on purpose */
import "./mocks";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FROST_CUP_SCHEDULE, FROST_CUP_TEAMS } from "../fixtures/frostCupSchedule";
import { buildLogScoreBody, sectionsForScoring, type AdminMatch } from "@/lib/tournament/scoringUi";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import { ADMIN, adminRequests, call, easternIn, leaks, mobileFindings, person, q, report, resetWorld, rng, scoreFor, seedAdmin, seedPeople, setPhase, steps, type Person } from "./day";

/**
 * Scenario D: the Frost Cup. 11 teams in ONE table, the 33 hand-picked group matches (FROST_CUP_SCHEDULE) imported through the real route,
 * the Frost Cup tiebreakers, a 6-team knockout with two byes (3rd v 6th, 4th v 5th), then Finish. Real route handlers, real PostgREST, real
 * Postgres with production's constraints; nothing of our own is mocked.
 */

const SEED = 35; // scores that make capped goal difference, strength of schedule and goals scored each decide a place

type Result = { a: string; b: string; sa: number; sb: number };
type Row = { team: string; pts: number; gf: number; ga: number };

// ---------- an independent oracle for the Frost Cup order (a different shape from lib/tournament/tiebreak.ts: sort, then settle runs) ----------
function oracle(teams: string[], results: Result[], draw: Map<string, number>): { order: string[]; rows: Map<string, Row> } {
  const rows = new Map<string, Row>(teams.map((t) => [t, { team: t, pts: 0, gf: 0, ga: 0 }]));
  const capped = new Map<string, number>(teams.map((t) => [t, 0]));
  for (const r of results) {
    const A = rows.get(r.a)!;
    const B = rows.get(r.b)!;
    A.gf += r.sa; A.ga += r.sb; B.gf += r.sb; B.ga += r.sa;
    if (r.sa > r.sb) A.pts += 3; else if (r.sb > r.sa) B.pts += 3; else { A.pts += 1; B.pts += 1; }
    capped.set(r.a, capped.get(r.a)! + Math.max(-4, Math.min(4, r.sa - r.sb)));
    capped.set(r.b, capped.get(r.b)! + Math.max(-4, Math.min(4, r.sb - r.sa)));
  }
  const sos = new Map<string, number>(teams.map((t) => [t, 0]));
  for (const r of results) {
    sos.set(r.a, sos.get(r.a)! + rows.get(r.b)!.pts);
    sos.set(r.b, sos.get(r.b)! + rows.get(r.a)!.pts);
  }
  const key = (t: string) => [rows.get(t)!.pts, capped.get(t)!, sos.get(t)!, rows.get(t)!.gf] as const;
  const sorted = [...teams].sort((x, y) => { const a = key(x); const b = key(y); return b[0] - a[0] || b[1] - a[1] || b[2] - a[2] || b[3] - a[3]; });
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i + 1;
    while (j < sorted.length && key(sorted[j]!).join() === key(sorted[i]!).join()) j++;
    const run = sorted.slice(i, j);
    if (run.length === 2) {
      const [x, y] = run as [string, string];
      let px = 0, py = 0;
      for (const r of results) {
        if (r.a === x && r.b === y) { if (r.sa > r.sb) px += 3; else if (r.sb > r.sa) py += 3; else { px++; py++; } }
        if (r.a === y && r.b === x) { if (r.sa > r.sb) py += 3; else if (r.sb > r.sa) px += 3; else { px++; py++; } }
      }
      const first = px > py ? [x, y] : py > px ? [y, x] : draw.get(x)! >= draw.get(y)! ? [x, y] : [y, x];
      run.splice(0, 2, ...first);
    } else if (run.length > 2) run.sort((p, c) => draw.get(c)! - draw.get(p)!);
    out.push(...run);
    i = j;
  }
  return { order: out, rows };
}

describe.skipIf(!REHEARSAL_ENABLED)("dress rehearsal D 11 teams, one table (Frost Cup)", { timeout: 600000 }, () => {
  let adminRoute: any, bracketAdmin: any, toolsRoute: any, bracketPlayer: any, publicRoute: any, listRoute: any;
  let tid = "";
  const rand = rng(11);
  const captains: Person[] = [];
  const players: Person[][] = [];
  const teamId = new Map<string, string>(); // team name -> captain row id
  const nameOf = new Map<string, string>(); // captain row id -> team name
  const regular = person(900, rand);
  const outsider = person(901, rand);
  const observed: Record<string, unknown> = {};
  const bugs: string[] = [];
  const secrets = { handles: [] as string[], instructions: ["Venmo @olivia-rehearsal 50 dollars per player"], fullNames: [] as string[] };

  const adm = (action: string, body: Record<string, unknown> = {}, as: string | null = ADMIN) => call(adminRoute.POST, "POST", "/api/admin/tournaments", { as, body: { action, ...body }, admin: true });
  const brk = (action: string, body: Record<string, unknown> = {}) => call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, body: { action, tournament_id: tid, ...body }, admin: true });
  const importNow = (extra: Record<string, unknown> = {}, as: string | null = ADMIN) => adm("import_group_schedule", { tournament_id: tid, text: FROST_CUP_SCHEDULE, ...extra }, as);
  const web = (m: { id: string }, a: number, b: number) =>
    call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: buildLogScoreBody(tid, { id: m.id, stage: "group" }, { scoreA: String(a), scoreB: String(b), goals: [], penaltyWinner: null }, false) });
  const count = (sql: string) => Number(psql(sql)[0]);
  const groupMatches = () => q<{ id: string; a: string; b: string; n: number; slot: number; field: number | null; at: string }>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id, 'b', team_b_id, 'n', match_number, 'slot', round_number, 'field', field_number, 'at', scheduled_at) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group'`);
  const adminBracket = () => call(bracketAdmin.GET, "GET", `/api/admin/tournaments/bracket?tournament_id=${tid}`, { as: ADMIN });
  const playerBracket = (as: string | null = regular.id) => call(bracketPlayer.GET, "GET", `/api/tournament/bracket?tournament_id=${tid}`, { as });

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    bracketAdmin = await import("@/app/api/admin/tournaments/bracket/route");
    toolsRoute = await import("@/app/api/admin/tournaments/team-tools/route");
    bracketPlayer = await import("@/app/api/tournament/bracket/route");
    publicRoute = await import("@/app/api/tournament/public/route");
    listRoute = await import("@/app/api/tournament/list/route");
    let n = 700;
    for (let t = 0; t < FROST_CUP_TEAMS.length; t++) {
      captains.push(person(n++, rand));
      players.push(Array.from({ length: 4 }, () => person(n++, rand)));
    }
    const everyone = [...captains, ...players.flat(), regular, outsider];
    seedPeople(everyone);
    secrets.handles = everyone.map((p) => p.ig);
    secrets.fullNames = everyone.map((p) => p.display);
    pushes.length = 0;
    steps.length = 0;
    mobileFindings.length = 0;
    for (const k of Object.keys(adminRequests)) delete adminRequests[k];
  }, 120000);

  afterAll(async () => {
    const r = report();
    mkdirSync("__tests__/rehearsal/.out", { recursive: true });
    writeFileSync("__tests__/rehearsal/.out/D_11_teams_one_table.json", JSON.stringify({ adminRequests: r.adminRequests, slowest: r.slowest, maxMs: r.maxStep?.ms ?? 0, steps: steps.length, observed, bugs, mobileFindings }, null, 1));
    await stopStack();
  });

  /** What the released app reads from the player bracket, and what a player must never see. */
  function checkPlayerView(label: string, json: any) {
    const l = leaks(label, json, secrets);
    if (l.length) bugs.push(...l);
    expect(l, l.join("\n")).toEqual([]);
    for (const k of ["teams", "matches", "standings", "upcoming", "top_scorers"]) if (!Array.isArray(json?.[k])) mobileFindings.push(`${label}: ${k} is not an array`);
    // the public view is unchanged: nothing from this change reaches it
    for (const m of json.matches ?? []) {
      expect(Object.keys(m).sort()).toEqual(["completed_at", "group_name", "id", "is_bye", "match_number", "score_a", "score_b", "scheduled_at", "stage", "started_at", "status", "team_a_id", "team_b_id", "winner_id", "won_on_penalties"].sort());
    }
    for (const s of json.standings ?? []) {
      expect(Object.keys(s).sort()).toEqual(["draws", "goal_difference", "goals_against", "goals_for", "group_id", "id", "losses", "points", "team_id", "wins"].sort());
    }
    expect(json).not.toHaveProperty("standings_ranked");
    expect(json).not.toHaveProperty("tiebreak_rule");
    for (const s of json.standings ?? []) if (typeof s.points !== "number" || typeof s.goal_difference !== "number" || typeof s.goals_for !== "number") mobileFindings.push(`${label}: a standings row has a non-number the app sorts by`);
    for (const m of json.matches ?? []) if (m.stage === "group" && m.group_name !== "A") mobileFindings.push(`${label}: a group match has no group name the app can match to its table`);
  }

  // ================= setup: a tournament with 11 paid teams of 5, built with the real admin routes =================
  it("1 the admin creates the tournament and 11 teams of 5 with the team tools; all are marked paid", async () => {
    setPhase("setup");
    const mk = await adm("create", { title: "Frost Cup Rehearsal", slug: "frost-cup-rehearsal", target_teams: 11, official_threshold: 8, max_teams: 12, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    tid = mk.json.tournament.id;
    expect((await adm("set_payment_options", { tournament_id: tid, payment_mode: "manual", payment_instructions: secrets.instructions[0] })).status).toBe(200);
    expect((await adm("set_travel_range", { tournament_id: tid, anyone: true })).status).toBe(200);
    for (let t = 0; t < FROST_CUP_TEAMS.length; t++) {
      const add = await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_team", tournament_id: tid, user_id: captains[t]!.id, team_name: FROST_CUP_TEAMS[t], captain_name: captains[t]!.display } });
      expect(add.status, JSON.stringify(add.json)).toBe(200);
      teamId.set(FROST_CUP_TEAMS[t]!, add.json.captain_id);
      nameOf.set(add.json.captain_id, FROST_CUP_TEAMS[t]!);
      for (const p of players[t]!) {
        const r = await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_player", captain_id: add.json.captain_id, user_id: p.id } });
        expect(r.status, JSON.stringify(r.json)).toBe(200);
      }
      const paid = await adm("mark_captain_paid", { tournament_id: tid, captain_id: add.json.captain_id });
      expect(paid.status, JSON.stringify(paid.json)).toBe(200);
    }
    expect(count(`select count(*) from public.tournament_captains where tournament_id = '${tid}' and status = 'payment_received'`)).toBe(11);
    expect((await adm("set_hub", { tournament_id: tid })).status).toBe(200);
    pushes.length = 0;
  });

  // ================= the import =================
  it("2 a dry run checks the 33 lines and writes nothing; a non-admin is refused; a name that does not match is reported, not guessed", async () => {
    setPhase("import");
    const dry = await importNow({ dry_run: true });
    expect(dry.status, JSON.stringify(dry.json)).toBe(200);
    expect(dry.json.dry_run).toBe(true);
    expect(dry.json.report.summary).toMatchObject({ matches: 33, slots: 9, fields: 4, teams: 11, games_min: 6, games_max: 6, opponents_min: 6, opponents_max: 6 });
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(0);
    expect(count(`select count(*) from public.tournament_groups where tournament_id = '${tid}'`)).toBe(0);

    for (const as of [regular.id, captains[0]!.id, null]) {
      const r = await importNow({}, as);
      expect([401, 403]).toContain(r.status);
    }
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(0);

    const typo = await importNow({ text: FROST_CUP_SCHEDULE.replace("Tuttle FC", "Tutle FC") });
    expect(typo.status).toBe(400);
    expect(typo.json.code).toBe("schedule_invalid");
    expect(typo.json.report.unmatched_names).toEqual(["Tutle FC"]);
    expect(typo.json.report.problems.join("\n")).toMatch(/"Tutle FC" does not match any approved team\. Nothing was guessed\./);
    expect(typo.json.report.teams_missing).toEqual([]); // Tuttle FC is on five other lines
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(0);

    const left = await importNow({ text: FROST_CUP_SCHEDULE.split("\n").filter((l) => !l.includes("Kydes FC")).join("\n") });
    expect(left.status).toBe(400);
    expect(left.json.report.teams_missing).toEqual(["Kydes FC"]);
    expect(left.json.report.problems.join("\n")).toContain("These approved teams are not in the schedule: Kydes FC.");

    const twice = await importNow({ text: FROST_CUP_SCHEDULE.replace("10:10,2,Mandem,Tuttle FC", "10:10,2,Mandem,Mozz FC") });
    expect(twice.status).toBe(400);
    expect(twice.json.report.problems.join("\n")).toMatch(/Mozz FC is already playing at 10:10 \(line 5\)/);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(0);
  });

  it("3 the import builds one table of 11 with 33 matches in time order, with time, slot and field saved, and tells nobody", async () => {
    const before = pushes.length;
    const r = await importNow();
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, dry_run: false, field_numbers_saved: true, slots_saved: true, notified: 0 });
    expect(pushes.length).toBe(before);

    const groups = q<{ group_name: string }>(`select jsonb_agg(jsonb_build_object('group_name', group_name)) from public.tournament_groups where tournament_id = '${tid}'`);
    expect(groups).toEqual([{ group_name: "A" }]);
    expect(count(`select count(*) from public.tournament_group_members where tournament_id = '${tid}'`)).toBe(11);

    const ms = groupMatches();
    expect(ms).toHaveLength(33);
    expect(ms.map((m) => m.n)).toEqual(Array.from({ length: 33 }, (_, i) => i + 1));
    expect(new Set(ms.map((m) => m.slot))).toEqual(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]));
    expect(new Set(ms.map((m) => m.field))).toEqual(new Set([1, 2, 3, 4]));
    // the first match, as written: 10:00 field 1 Mozz FC v Dawgs FC; times are Eastern on the tournament's date
    expect(ms[0]).toMatchObject({ slot: 1, field: 1, a: teamId.get("Mozz FC"), b: teamId.get("Dawgs FC") });
    const eastern = psql(`select to_char(scheduled_at at time zone 'America/New_York', 'HH24:MI') || ' ' || field_number from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' order by match_number`);
    expect(eastern[0]).toBe("10:00 1");
    expect(eastern[32]).toBe("11:20 4");
    expect(eastern[4]).toBe("10:10 1");
    const day = psql(`select (select to_char(start_at at time zone 'America/New_York', 'YYYY-MM-DD') from public.tournaments where id = '${tid}')`)[0];
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and to_char(scheduled_at at time zone 'America/New_York', 'YYYY-MM-DD') <> '${day}'`)).toBe(0);
    // every team: 6 games against 6 different teams
    const per = psql(`select n from (select team, count(*) n, count(distinct opp) d from (select team_a_id team, team_b_id opp from public.tournament_matches where tournament_id = '${tid}' union all select team_b_id, team_a_id from public.tournament_matches where tournament_id = '${tid}') x group by team) y where n = 6 and d = 6`);
    expect(per).toHaveLength(11);
    // the table starts at zero, and the audit line says who and what
    expect(count(`select count(*) from public.tournament_group_members where tournament_id = '${tid}' and points = 0 and goals_for = 0`)).toBe(11);
    const audit = q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail)) from public.admin_audit_log where action = 'tournament_group_schedule_import'`);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor: ADMIN, detail: { tournament_id: tid, matches: 33, teams: 11, slots: 9, field_numbers_saved: true } });

    // players see the bracket with the table; the released app can read it (names, numbers, arrays), and nothing new is exposed
    const pb = await playerBracket();
    expect(pb.status).toBe(200);
    checkPlayerView("after import", pb.json);
    expect(pb.json.matches.filter((m: any) => m.stage === "group")).toHaveLength(33);
    expect(pb.json.matches[0].scheduled_at).toBeTruthy();
    expect(pb.json.standings).toHaveLength(11);
    observed.afterImport = { matches: 33, teams: pb.json.teams.length };
  });

  it("4 importing again asks to confirm before it deletes anything; with the confirm it replaces, and can tell the teams", async () => {
    const again = await importNow();
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("confirm_required");
    expect(again.json.error).toMatch(/This deletes the 33 existing matches and cannot be undone\. Nothing has a score yet\./);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(33);
    // with the confirm but without asking to tell the teams: nobody is pushed
    const quiet = await importNow({ confirm_wipe: true });
    expect(quiet.status, JSON.stringify(quiet.json)).toBe(200);
    expect(quiet.json.notified).toBe(0);
    expect(pushes.filter((p) => p.data.kind === "tournament_bracket_generated")).toHaveLength(0);
    const before = pushes.length;
    const ok = await importNow({ confirm_wipe: true, notify: true });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}'`)).toBe(33);
    expect(count(`select count(*) from public.tournament_groups where tournament_id = '${tid}'`)).toBe(1);
    // the 11 captains and their 44 accepted players, once each, with the usual bracket-live message
    const live = pushes.slice(before).filter((p) => p.data.kind === "tournament_bracket_generated");
    expect(live).toHaveLength(55);
    expect(new Set(live.map((p) => p.userId)).size).toBe(55);
    expect(live.every((p) => p.title === "Bracket is live")).toBe(true);
    expect(live.some((p) => p.userId === regular.id)).toBe(false);
  });

  it("5 the Frost Cup tiebreakers: a non-admin and a bad value are refused, the admin sets it, one audit line", async () => {
    expect((await adm("set_tiebreak_rule", { tournament_id: tid, rule: "frost_cup" }, captains[0]!.id)).status).toBe(403);
    const bad = await adm("set_tiebreak_rule", { tournament_id: tid, rule: "whatever" });
    expect(bad.status).toBe(400);
    expect(bad.json.error).toBe("Choose Standard or Frost Cup.");
    expect((await adminBracket()).json.tiebreak_rule).toBe("standard");
    const ok = await adm("set_tiebreak_rule", { tournament_id: tid, rule: "frost_cup" });
    expect(ok.status, JSON.stringify(ok.json)).toBe(200);
    expect(ok.json).toMatchObject({ rule: "frost_cup", label: "Frost Cup" });
    expect((await adminBracket()).json.tiebreak_rule).toBe("frost_cup");
    const lines = q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail)) from public.admin_audit_log where action = 'tournament_tiebreak_rule_set'`);
    expect(lines).toEqual([{ actor: ADMIN, detail: { tournament_id: tid, from: "standard", to: "frost_cup" } }]);
    // the stored draw is fixed here so the order is the same every run
    const ids = [...teamId.values()];
    ids.forEach((id, i) => psql(`update public.tournament_group_members set tiebreak_draw = ${((i * 37 + SEED) % 97) / 97} where tournament_id = '${tid}' and team_id = '${id}'`));
  });

  // ================= the group stage =================
  let ms: ReturnType<typeof groupMatches> = [];
  const results: Result[] = [];

  it("6 the scoring page lists the matches in time order, with slot and field (the same helper the page uses)", async () => {
    const g = await adminBracket();
    const sections = sectionsForScoring(g.json.matches as AdminMatch[]);
    expect(sections).toHaveLength(1);
    expect(sections[0]!.title).toBe("Group A");
    expect(sections[0]!.rounds.map((r) => r.label)).toEqual(["Slot 1 · 10:00 AM", "Slot 2 · 10:10 AM", "Slot 3 · 10:20 AM", "Slot 4 · 10:30 AM", "Slot 5 · 10:40 AM", "Slot 6 · 10:50 AM", "Slot 7 · 11:00 AM", "Slot 8 · 11:10 AM", "Slot 9 · 11:20 AM"]);
    expect(sections[0]!.rounds[0]!.matches.map((m) => m.field_number)).toEqual([1, 2, 3, 4]);
    expect(sections[0]!.rounds[2]!.matches.map((m) => m.field_number)).toEqual([1, 2, 3]);
  });

  it("7 Generate Knockout is refused until the last group match has a score; every match is scored through the real score route", async () => {
    setPhase("scoring groups");
    ms = groupMatches();
    const scoreRand = rng(SEED);
    for (const m of ms) {
      const [sa, sb] = scoreFor(scoreRand);
      results.push({ a: m.a, b: m.b, sa, sb });
    }
    for (let i = 0; i < 32; i++) {
      const r = await web(ms[i]!, results[i]!.sa, results[i]!.sb);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
    }
    const early = await brk("generate_knockout");
    expect(early.status).toBe(400);
    expect(early.json.code).toBe("group_matches_unscored");
    expect(early.json.error).toBe("Score every group match first. 1 match still has no score.");
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group'`)).toBe(0);
    const last = await web(ms[32]!, results[32]!.sa, results[32]!.sb);
    expect(last.status, JSON.stringify(last.json)).toBe(200);
    // a wrong score is edited: not stacked
    const wrong = await web(ms[5]!, 9, 0);
    expect(wrong.status).toBe(200);
    const fixed = await web(ms[5]!, results[5]!.sa, results[5]!.sb);
    expect(fixed.status).toBe(200);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' and completed_at is not null`)).toBe(33);
    observed.adminRequestsToScoreGroup = adminRequests["scoring groups"];
  });

  it("8 importing now (33 scored matches) is refused without the confirm and changes nothing", async () => {
    const r = await importNow();
    expect(r.status).toBe(409);
    expect(r.json.code).toBe("confirm_required");
    expect(r.json.error).toMatch(/This deletes 33 scored matches and cannot be undone\./);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and completed_at is not null`)).toBe(33);
    const dry = await importNow({ dry_run: true });
    expect(dry.json.will_replace).toMatchObject({ total_matches: 33, scored_matches: 33 });
  });

  let frost: string[] = [];
  it("9 the table matches an independent calculation, in the Frost Cup order, with a plain note on every place a tiebreaker settled", async () => {
    const ids = [...teamId.values()];
    const draw = new Map(q<{ team_id: string; tiebreak_draw: number }>(`select jsonb_agg(jsonb_build_object('team_id', team_id, 'tiebreak_draw', tiebreak_draw)) from public.tournament_group_members where tournament_id = '${tid}'`).map((x) => [x.team_id, Number(x.tiebreak_draw)]));
    const exp = oracle(ids, results, draw);
    frost = exp.order;
    const g = await adminBracket();
    expect(g.status).toBe(200);
    for (const s of g.json.standings) {
      const e = exp.rows.get(s.team_id)!;
      expect([s.points, s.goals_for, s.goals_against, s.goal_difference]).toEqual([e.pts, e.gf, e.ga, e.gf - e.ga]);
    }
    const ranked = (g.json.standings_ranked as any[]).sort((a, b) => a.rank - b.rank);
    expect(ranked.map((r) => r.team_id)).toEqual(exp.order);
    expect(ranked.map((r) => r.rank)).toEqual(Array.from({ length: 11 }, (_, i) => i + 1));
    const notes = ranked.map((r) => r.note).filter(Boolean) as string[];
    expect(notes.length).toBeGreaterThan(0);
    for (const n of notes) expect(n).toMatch(/^Level on points\. Settled by (goal difference \(capped at 4 a game\)|strength of schedule|goals scored|the game between the two|the stored draw)\.$/);
    expect(notes.some((n) => /capped at 4/.test(n))).toBe(true);
    expect(notes.some((n) => /strength of schedule/.test(n))).toBe(true);
    // the setting matters: the standard order would have put different teams in the top 6
    const std = oracleStandard(ids, results, draw);
    observed.frostTop6 = exp.order.slice(0, 6).map((t) => nameOf.get(t));
    observed.standardTop6 = std.slice(0, 6).map((t) => nameOf.get(t));
    expect(exp.order.slice(0, 6)).not.toEqual(std.slice(0, 6));
    observed.tieNotes = notes;
    // players still see the plain table the app has always read
    const pb = await playerBracket();
    checkPlayerView("group stage done", pb.json);
  });

  it("10 Generate Knockout makes the 6-team bracket from the Frost Cup order: 1st bye, 4th v 5th, 2nd bye, 3rd v 6th", async () => {
    setPhase("knockout");
    const gen = await brk("generate_knockout");
    expect(gen.status, JSON.stringify(gen.json)).toBe(200);
    const ko = q<{ stage: string; a: string; b: string | null; bye: boolean; n: number }>(`select jsonb_agg(jsonb_build_object('stage', stage, 'a', team_a_id, 'b', team_b_id, 'bye', is_bye, 'n', match_number) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group'`);
    expect(ko).toEqual([
      { stage: "qf", a: frost[0], b: null, bye: true, n: 1000 },
      { stage: "qf", a: frost[3], b: frost[4], bye: false, n: 1001 },
      { stage: "qf", a: frost[1], b: null, bye: true, n: 1002 },
      { stage: "qf", a: frost[2], b: frost[5], bye: false, n: 1003 },
    ]);
    observed.knockoutRows = ko.map((k) => `${nameOf.get(k.a)}${k.b ? ` v ${nameOf.get(k.b)}` : " (bye)"}`);
    const pb = await playerBracket();
    checkPlayerView("knockout", pb.json);
    // later rounds are shown as placeholders until the winners are known
    expect(pb.json.upcoming.map((u: any) => u.stage)).toEqual(["sf", "sf", "final"]);
  });

  it("11 quarter-finals, semi-finals (1st v winner(4th v 5th), 2nd v winner(3rd v 6th)) and the final are scored; a level match goes to penalties", async () => {
    setPhase("knockout scoring");
    const open = () => q<{ id: string; stage: string; a: string; b: string; n: number }>(`select jsonb_agg(jsonb_build_object('id', id, 'stage', stage, 'a', team_a_id, 'b', team_b_id, 'n', match_number) order by stage, match_number) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group' and completed_at is null and is_bye = false and team_a_id is not null and team_b_id is not null`);
    // quarter-finals: 4th beats 5th; 3rd v 6th ends level and 6th wins on penalties
    let o = open();
    expect(o.map((m) => m.stage)).toEqual(["qf", "qf"]);
    const q45 = o.find((m) => m.a === frost[3])!;
    const q36 = o.find((m) => m.a === frost[2])!;
    expect((await brk("log_score", { match_id: q45.id, score_a: 2, score_b: 0 })).status).toBe(200);
    const noPen = await brk("log_score", { match_id: q36.id, score_a: 1, score_b: 1 });
    expect(noPen.status).toBe(400);
    const pen = await brk("log_score", { match_id: q36.id, score_a: 1, score_b: 1, winner_id: frost[5] });
    expect(pen.status, JSON.stringify(pen.json)).toBe(200);
    expect(pen.json.won_on_penalties).toBe(true);
    // semi-finals
    o = open();
    expect(o.map((m) => m.stage)).toEqual(["sf", "sf"]);
    const pair = (m: { a: string; b: string }) => [m.a, m.b].sort().join("|");
    expect(o.map(pair).sort()).toEqual([[frost[0], frost[3]].sort().join("|"), [frost[1], frost[5]].sort().join("|")].sort());
    for (const m of o) expect((await brk("log_score", { match_id: m.id, score_a: 3, score_b: 1 })).status).toBe(200);
    // final
    o = open();
    expect(o.map((m) => m.stage)).toEqual(["final"]);
    expect([o[0]!.a, o[0]!.b].sort()).toEqual([frost[0], frost[1]].sort());
    expect((await brk("log_score", { match_id: o[0]!.id, score_a: 2, score_b: 1 })).status).toBe(200);
    expect(open()).toHaveLength(0);
    const pb = await playerBracket();
    checkPlayerView("after the final", pb.json);
  });

  it("12 Finish turns it off for players with no push, and is safe to press twice", async () => {
    const b = pushes.length;
    const f1 = await brk("finish_tournament");
    expect(f1.status, JSON.stringify(f1.json)).toBe(200);
    const f2 = await brk("finish_tournament");
    expect(f2.json.already_finished).toBe(true);
    expect(pushes.length).toBe(b);
    const list = await call(listRoute.GET, "GET", "/api/tournament/list", { as: regular.id });
    expect(list.status).toBe(200);
    const pub = await call(publicRoute.GET, "GET", "/api/tournament/public", { as: regular.id });
    expect(pub.status).toBe(200);
    for (const [label, c] of [["list", list], ["public", pub]] as const) {
      const l = leaks(`after Finish/${label}`, c.json, secrets, { allowPaymentMode: label === "public" });
      expect(l, l.join("\n")).toEqual([]);
    }
  });

  it("13 the day's numbers: admin requests to run the whole day, the slowest step, anything the released app could not read", () => {
    const r = report();
    observed.adminRequestsByPhase = r.adminRequests;
    observed.slowest = r.slowest.map((s) => `${s.step} ${s.ms.toFixed(0)} ms`);
    observed.mobileFindings = mobileFindings.length;
    expect(r.maxStep!.ms).toBeLessThan(15000);
    expect(mobileFindings, mobileFindings.join("\n")).toEqual([]);
  });
});

/** The standard rule (points, goal difference, goals scored, head-to-head among the level teams, draw), for the "setting matters" check. */
function oracleStandard(teams: string[], results: Result[], draw: Map<string, number>): string[] {
  const pts = new Map<string, number>(teams.map((t) => [t, 0]));
  const gf = new Map<string, number>(teams.map((t) => [t, 0]));
  const ga = new Map<string, number>(teams.map((t) => [t, 0]));
  for (const r of results) {
    gf.set(r.a, gf.get(r.a)! + r.sa); ga.set(r.a, ga.get(r.a)! + r.sb); gf.set(r.b, gf.get(r.b)! + r.sb); ga.set(r.b, ga.get(r.b)! + r.sa);
    if (r.sa > r.sb) pts.set(r.a, pts.get(r.a)! + 3); else if (r.sb > r.sa) pts.set(r.b, pts.get(r.b)! + 3); else { pts.set(r.a, pts.get(r.a)! + 1); pts.set(r.b, pts.get(r.b)! + 1); }
  }
  const gd = (t: string) => gf.get(t)! - ga.get(t)!;
  return [...teams].sort((x, y) => pts.get(y)! - pts.get(x)! || gd(y) - gd(x) || gf.get(y)! - gf.get(x)! || draw.get(y)! - draw.get(x)!);
}
