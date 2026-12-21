/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON; the harness reads them loosely on purpose */
import "./mocks";
import { mkdirSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FROST_CUP_SCHEDULE, FROST_CUP_TEAMS } from "../fixtures/frostCupSchedule";
import { buildLogScoreBody } from "@/lib/tournament/scoringUi";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import { ADMIN, call, easternIn, leaks, person, q, report, resetWorld, rng, scoreFor, seedAdmin, seedPeople, setPhase, steps, table, type Person } from "./day";

/**
 * Scenario E: the Frost Cup day with TEAM SCORE REPORTS. 11 teams of 5, the 33 imported group matches, and every match reported by the
 * teams from their private links through the real route handlers, real PostgREST and real Postgres with production's rules. Covers: both
 * agree, a disagreement (three ways it ends), only one team reports, a double tap, both phones at the same instant, a retry after a
 * failure, an edit before confirmation, an attempted change after confirmation, a wrong token, rated and unrated, and what a team can
 * and cannot see. Nothing of our own is mocked.
 */

type Team = { name: string; captain: Person; players: Person[]; id: string; token: string; ip: string };

describe.skipIf(!REHEARSAL_ENABLED)("dress rehearsal E: team score reports on Frost Cup day", { timeout: 900000 }, () => {
  const extra: Person[] = []; // the two teams of the small unrated tournament
  let adminRoute: any, bracketAdmin: any, toolsRoute: any, reportRoute: any, reportsAdmin: any;
  let tid = "";
  const rand = rng(21);
  const scoreRand = rng(35);
  const teams: Team[] = [];
  const byName = new Map<string, Team>();
  const byId = new Map<string, Team>();
  const regular = person(1900, rand);
  const outsider = person(1901, rand);
  const everyone: Person[] = [];
  const secrets = { handles: [] as string[], instructions: ["Venmo @olivia-rehearsal 50 dollars per player"], fullNames: [] as string[] };
  const bugs: string[] = [];
  const observed: Record<string, unknown> = {};
  const expected = new Map<number, { sa: number; sb: number }>(); // match number -> the official score we expect
  let seq = 1000;
  const rosterKeys = new Map<string, string[]>(); // team name -> keys of its 5 players

  const count = (sql: string) => Number(psql(sql)[0]);
  const adm = (action: string, body: Record<string, unknown> = {}, as: string | null = ADMIN) => call(adminRoute.POST, "POST", "/api/admin/tournaments", { as, body: { action, ...body }, admin: true });
  const brk = (action: string, body: Record<string, unknown> = {}) => call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: { action, tournament_id: tid, ...body } });
  const web = (matchId: string, a: number, b: number) => call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: buildLogScoreBody(tid, { id: matchId, stage: "group" }, { scoreA: String(a), scoreB: String(b), goals: [], penaltyWinner: null }, false) });
  const links = (action: string, body: Record<string, unknown> = {}, as: string | null = ADMIN) => call(reportsAdmin.POST, "POST", "/api/admin/tournaments/team-reports", { as, admin: true, body: { action, tournament_id: tid, ...body } });
  const attention = () => call(reportsAdmin.GET, "GET", `/api/admin/tournaments/team-reports?tournament_id=${tid}`, { as: ADMIN });
  const matchRows = () => q<{ id: string; a: string; b: string; n: number; slot: number }>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id, 'b', team_b_id, 'n', match_number, 'slot', round_number) order by match_number) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group'`);
  let ms: { id: string; a: string; b: string; n: number; slot: number }[] = [];
  const M = (n: number) => ms.find((m) => m.n === n)!;
  const mvpPushes = (matchId: string) => pushes.filter((p) => p.data.kind === "tournament_mvp_vote" && p.data.match_id === matchId);
  const official = (matchId: string) => q<any>(`select jsonb_agg(jsonb_build_object('a', score_a, 'b', score_b, 'done', completed_at is not null)) from public.tournament_matches where id = '${matchId}'`)[0];
  const goalRows = (matchId: string) => count(`select count(*) from public.tournament_match_goals where match_id = '${matchId}'`);
  const reportRows = (matchId: string) => count(`select count(*) from public.tournament_match_reports where match_id = '${matchId}'`);
  const auditCount = (action: string, matchId: string) => count(`select count(*) from public.admin_audit_log where action = '${action}' and detail->>'match_id' = '${matchId}'`);

  /** Every response a team's link returns is checked for what must never be in it. */
  function scan(label: string, json: any, team: Team | null) {
    const mine = new Set([team?.captain, ...(team?.players ?? [])].filter(Boolean).map((p) => p!.display));
    const others = everyone.filter((p) => !mine.has(p.display));
    const found = leaks(label, json, { handles: secrets.handles, instructions: secrets.instructions, fullNames: others.map((p) => p.display) });
    const text = JSON.stringify(json ?? null);
    for (const p of everyone) {
      if (text.includes(p.username)) found.push(`${label}: a username (${p.username})`);
      if (text.includes(p.id)) found.push(`${label}: a user id`);
    }
    for (const t of teams) {
      if (t.id && text.includes(t.id)) found.push(`${label}: a team's internal id`);
      if (t.token && text.includes(t.token)) found.push(`${label}: a link token echoed back`);
    }
    if (/@/.test(text)) found.push(`${label}: an @ (an email or a handle)`);
    if (/payment|stripe|zelle|paypal|venmo|rating|reliab|exact|instagram|email|phone/i.test(text)) found.push(`${label}: a word that belongs to payment, ratings or contact details`);
    if (found.length) bugs.push(...found);
    expect(found, found.join("\n")).toEqual([]);
  }

  async function hit(method: "GET" | "POST", token: string, body?: unknown, opts: { ip?: string; team?: Team | null; label?: string; scanIt?: boolean } = {}) {
    const team = opts.team === undefined ? teams.find((t) => t.token === token) ?? null : opts.team;
    const req = new Request(`http://rehearsal.test/api/report/${token}`, {
      method,
      headers: { "content-type": "application/json", "x-forwarded-for": opts.ip ?? team?.ip ?? "10.9.9.9" },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const handler = method === "GET" ? reportRoute.GET : reportRoute.POST;
    const res = await handler(req, { params: Promise.resolve({ token }) });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { _raw: text };
    }
    steps.push({ step: `report: ${method}`, ms: 0, requests: 0 });
    if (opts.scanIt !== false) scan(opts.label ?? `${method} /api/report`, json, team);
    expect(res.headers.get("cache-control")).toBe("no-store");
    return { status: res.status, json };
  }
  const view = (t: Team) => hit("GET", t.token);
  const statusOf = async (t: Team, matchId: string) => (await view(t)).json.matches.find((m: any) => m.id === matchId)?.status;

  /** Goals for `own` goals: players in turn, and (when asked) the last one as "Own goal / other". */
  function goals(t: Team, n: number, own: number, withOther = false) {
    const keys = rosterKeys.get(t.name)!;
    const out: any[] = Array.from({ length: own }, (_, i) => ({ key: keys[(n + i) % keys.length] }));
    if (withOther && own > 0) out[own - 1] = { other: true };
    return out;
  }
  const submit = (t: Team, m: { id: string; n: number }, own: number, opp: number, o: { seq?: number; other?: boolean; goals?: any[] } = {}) =>
    hit("POST", t.token, { match_id: m.id, own_score: own, opp_score: opp, goals: o.goals ?? goals(t, m.n, own, o.other), client_seq: o.seq ?? ++seq });
  /** Both teams report the same score: team A in order then B (or the other way round). Returns both replies. */
  async function bothAgree(m: { id: string; a: string; b: string; n: number }, sa: number, sb: number, o: { bFirst?: boolean; other?: boolean } = {}) {
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    const first = o.bFirst ? [B, sb, sa] : [A, sa, sb];
    const second = o.bFirst ? [A, sa, sb] : [B, sb, sa];
    const r1 = await submit(first[0] as Team, m, first[1] as number, first[2] as number, { other: o.other });
    const r2 = await submit(second[0] as Team, m, second[1] as number, second[2] as number, { other: o.other });
    expected.set(m.n, { sa, sb });
    return { r1, r2 };
  }

  beforeAll(async () => {
    await startStack();
    resetWorld();
    seedAdmin();
    psql("update public.app_flags set enabled = true where key in ('rating_v2', 'rating_results');");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    bracketAdmin = await import("@/app/api/admin/tournaments/bracket/route");
    toolsRoute = await import("@/app/api/admin/tournaments/team-tools/route");
    reportRoute = await import("@/app/api/report/[token]/route");
    reportsAdmin = await import("@/app/api/admin/tournaments/team-reports/route");
    let n = 1700;
    const people: { captain: Person; players: Person[] }[] = [];
    for (let t = 0; t < FROST_CUP_TEAMS.length; t++) people.push({ captain: person(n++, rand), players: Array.from({ length: 4 }, () => person(n++, rand)) });
    for (let i = 0; i < 10; i++) extra.push(person(1800 + i, rand));
    everyone.push(...people.flatMap((p) => [p.captain, ...p.players]), regular, outsider, ...extra);
    seedPeople(everyone);
    secrets.handles = everyone.map((p) => p.ig);
    secrets.fullNames = everyone.map((p) => p.display);
    people.forEach((p, i) => teams.push({ name: FROST_CUP_TEAMS[i]!, captain: p.captain, players: p.players, id: "", token: "", ip: `10.1.0.${i + 1}` }));
    pushes.length = 0;
    steps.length = 0;
  }, 120000);

  afterAll(async () => {
    const r = report();
    mkdirSync("__tests__/rehearsal/.out", { recursive: true });
    writeFileSync("__tests__/rehearsal/.out/E_team_reports.json", JSON.stringify({ adminRequests: r.adminRequests, observed, bugs }, null, 1));
    await stopStack();
  });

  // ================= setup =================
  it("1 the admin sets up the tournament, 11 paid teams of 5, and imports the 33 group matches", async () => {
    setPhase("setup");
    const mk = await adm("create", { title: "Frost Cup Reports", slug: "frost-cup-reports", target_teams: 11, official_threshold: 8, max_teams: 12, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    tid = mk.json.tournament.id;
    expect((await adm("set_payment_options", { tournament_id: tid, payment_mode: "manual", payment_instructions: secrets.instructions[0] })).status).toBe(200);
    expect((await adm("set_travel_range", { tournament_id: tid, anyone: true })).status).toBe(200);
    for (const t of teams) {
      const add = await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_team", tournament_id: tid, user_id: t.captain.id, team_name: t.name, captain_name: t.captain.display } });
      expect(add.status, JSON.stringify(add.json)).toBe(200);
      t.id = add.json.captain_id;
      byName.set(t.name, t);
      byId.set(t.id, t);
      for (const p of t.players) expect((await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_player", captain_id: t.id, user_id: p.id } })).status).toBe(200);
      expect((await adm("mark_captain_paid", { tournament_id: tid, captain_id: t.id })).status).toBe(200);
    }
    expect((await adm("set_hub", { tournament_id: tid })).status).toBe(200);
    expect((await brk("set_rating_options", { rated: true })).status).toBe(200); // this day counts for ratings; it can't be switched once a score is in
    const imp = await adm("import_group_schedule", { tournament_id: tid, text: FROST_CUP_SCHEDULE });
    expect(imp.status, JSON.stringify(imp.json)).toBe(200);
    ms = matchRows();
    expect(ms).toHaveLength(33);
    pushes.length = 0;
  });

  // ================= links =================
  it("2 every approved team gets its own private link; only an admin can see or change them; the database holds only hashes", async () => {
    setPhase("links");
    for (const as of [regular.id, teams[0]!.captain.id, null]) expect([401, 403]).toContain((await links("ensure_links", {}, as)).status);
    expect(count(`select count(*) from public.tournament_report_links`)).toBe(0);

    const ens = await links("ensure_links");
    expect(ens.status, JSON.stringify(ens.json)).toBe(200);
    expect(ens.json.links).toHaveLength(11);
    for (const l of ens.json.links) {
      expect(l.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      byId.get(l.captain_id)!.token = l.token;
      expect(l.team_name).toBe(byId.get(l.captain_id)!.name);
    }
    expect(new Set(teams.map((t) => t.token)).size).toBe(11);
    expect((await links("ensure_links")).json.links.map((l: any) => l.token).sort()).toEqual(teams.map((t) => t.token).sort()); // safe to repeat

    expect(count(`select count(*) from public.tournament_report_links`)).toBe(11);
    for (const t of teams) {
      expect(count(`select count(*) from public.tournament_report_links where token_hash = '${t.token}'`)).toBe(0);
      expect(count(`select count(*) from (select row_to_json(l)::text x from public.tournament_report_links l) y where x like '%${t.token}%'`)).toBe(0);
    }
    expect(count(`select count(*) from public.tournament_report_links where token_hash ~ '^[0-9a-f]{64}$'`)).toBe(11);
    observed.links = 11;
  });

  it("3 a wrong link is the same 404 every time, and creates nothing", async () => {
    const guesses = ["short", "a".repeat(42), `${"a".repeat(42)}!`, "..%2F..%2Fetc", "A".repeat(43), "B".repeat(43)];
    const bodies = new Set<string>();
    let i = 0;
    for (const g of guesses) {
      for (const method of ["GET", "POST"] as const) {
        const r = await hit(method, g, method === "POST" ? { match_id: M(1).id, own_score: 1, opp_score: 0, goals: [{ other: true }], client_seq: 1 } : undefined, { ip: `10.8.0.${++i}`, team: null });
        expect(r.status).toBe(404);
        bodies.add(JSON.stringify(r.json));
      }
    }
    expect(bodies.size).toBe(1);
    expect(count(`select count(*) from public.tournament_match_reports`)).toBe(0);
  });

  // ================= what a team sees =================
  it("4 a team sees its own roster and its own 6 group matches, and nothing about anyone else", async () => {
    setPhase("view");
    for (const t of teams) {
      const r = await view(t);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(Object.keys(r.json).sort()).toEqual(["current_match_id", "matches", "ok", "roster", "server_time", "team"]);
      expect(r.json.team).toEqual({ name: t.name });
      const mine = [t.captain, ...t.players].map((p) => p.display).sort();
      expect(r.json.roster.map((p: any) => p.name).sort()).toEqual(mine);
      for (const p of r.json.roster) expect(Object.keys(p).sort()).toEqual(["key", "name"]);
      rosterKeys.set(t.name, r.json.roster.map((p: any) => p.key));
      expect(r.json.matches).toHaveLength(6);
      for (const m of r.json.matches) {
        expect(Object.keys(m).sort()).toEqual(["can_edit", "field", "id", "my_report", "official", "opponent", "slot", "status", "time"]);
        expect(m.status).toBe("not_reported");
        const row = ms.find((x) => x.id === m.id)!;
        expect([row.a, row.b]).toContain(t.id);
        expect(m.opponent).toBe(byId.get(row.a === t.id ? row.b : row.a)!.name);
      }
      const first = [...r.json.matches].sort((a: any, b: any) => a.time.localeCompare(b.time))[0];
      expect(r.json.current_match_id).toBe(first.id);
    }
    expect(new Set([...rosterKeys.values()].flat()).size).toBe(55); // a key is only meaningful on its own team's page
  });

  it("5 a team cannot report a match that is not its own, or one that does not exist", async () => {
    const T = teams[0]!;
    const notMine = ms.find((m) => m.a !== T.id && m.b !== T.id)!;
    for (const matchId of [notMine.id, "00000000-0000-4000-8000-000000000001", "not-an-id", ""]) {
      const r = await hit("POST", T.token, { match_id: matchId, own_score: 0, opp_score: 0, goals: [], client_seq: ++seq });
      expect([400, 404]).toContain(r.status);
      expect(r.json.ok).not.toBe(true);
    }
    expect(count(`select count(*) from public.tournament_match_reports`)).toBe(0);
  });

  it("6 a report that does not add up, or names someone else's player, is refused in plain words and saves nothing", async () => {
    const T = teams[0]!;
    const mine = ms.find((m) => m.a === T.id || m.b === T.id)!;
    const other = teams[1]!;
    const wrong = await submit(T, mine, 3, 1, { goals: goals(T, 1, 2) });
    expect(wrong.status).toBe(400);
    expect(wrong.json.code).toBe("scorers_do_not_add_up");
    expect(wrong.json.error).toBe("Your team scored 3 goals but only 2 scorers are picked. Tap a name for the last goal, or tap \"Own goal / other\".");
    const tooMany = await submit(T, mine, 1, 1, { goals: goals(T, 1, 3) });
    expect(tooMany.json.error).toBe("Your team scored 1 goal but 3 scorers are picked. Remove 2.");
    const foreign = await submit(T, mine, 1, 0, { goals: [{ key: rosterKeys.get(other.name)![0] }] });
    expect(foreign.status).toBe(400);
    expect(foreign.json.code).toBe("unknown_scorer");
    for (const bad of [100, -1, 1.5, "x", null]) expect((await submit(T, mine, bad as any, 0, { goals: [] })).status).toBe(400);
    expect((await hit("POST", T.token, { match_id: mine.id, own_score: 0, opp_score: 0, client_seq: 1 })).status).toBe(400); // no scorer list at all
    expect(reportRows(mine.id)).toBe(0);
  });

  // ================= both agree =================
  it("7 both teams send the same score: it becomes official once, with the scorers, the standings, one MVP vote push and one audit line", async () => {
    setPhase("agree");
    const m = M(1);
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    const r1 = await submit(B, m, 1, 2); // the second-named team reports first
    expect(r1.status, JSON.stringify(r1.json)).toBe(200);
    expect(r1.json).toMatchObject({ ok: true, status: "sent", official: null });
    expect(await statusOf(B, m.id)).toBe("sent");
    expect(await statusOf(A, m.id)).toBe("other_sent"); // the other team's score is never shown
    expect(JSON.stringify((await view(A)).json)).not.toContain('"opp_score":2');
    expect(official(m.id).done).toBe(false);
    expect(mvpPushes(m.id)).toHaveLength(0);

    const r2 = await submit(A, m, 2, 1);
    expect(r2.json).toMatchObject({ ok: true, status: "confirmed", official: { own: 2, opp: 1 } });
    expected.set(1, { sa: 2, sb: 1 });
    expect(official(m.id)).toEqual({ a: 2, b: 1, done: true });
    expect(goalRows(m.id)).toBe(3); // 2 for A, 1 for B
    expect(count(`select count(*) from public.tournament_match_goals where match_id = '${m.id}' and team_id = '${A.id}'`)).toBe(2);
    expect(mvpPushes(m.id)).toHaveLength(10); // 5 + 5 players, once
    expect(auditCount("tournament_score_reported_by_teams", m.id)).toBe(1);
    const a = q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail)) from public.admin_audit_log where action = 'tournament_score_reported_by_teams' and detail->>'match_id' = '${m.id}'`)[0];
    expect(a).toMatchObject({ actor: null, detail: { source: "teams", score_a: 2, score_b: 1, tournament_id: tid } });
    expect(count(`select points from public.tournament_group_members where tournament_id = '${tid}' and team_id = '${A.id}'`)).toBe(3);
    expect(await statusOf(A, m.id)).toBe("confirmed");
    expect((await view(B)).json.matches.find((x: any) => x.id === m.id).official).toEqual({ own: 1, opp: 2 }); // each team sees its own score first

    // sending again after it is official changes nothing and sends nothing
    const again = await submit(A, m, 2, 1);
    expect(again.status).toBe(409);
    expect(again.json.code).toBe("confirmed");
    expect(mvpPushes(m.id)).toHaveLength(10);
    expect(goalRows(m.id)).toBe(3);
    observed.mvpPushesPerMatch = 10;
  });

  it("8 a score the organizer types in sends exactly the same push as one the teams agreed, and is logged", async () => {
    const m = M(2);
    const r = await web(m.id, 0, 3);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expected.set(2, { sa: 0, sb: 3 });
    expect(mvpPushes(m.id)).toHaveLength(10);
    const a = q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail)) from public.admin_audit_log where action = 'tournament_score_entered' and detail->>'match_id' = '${m.id}'`)[0];
    expect(a).toMatchObject({ actor: ADMIN, detail: { source: "admin", score_a: 0, score_b: 3, replaced_an_official_score: false, team_reports_on_file: 0 } });
    expect(auditCount("tournament_score_reported_by_teams", m.id)).toBe(0);
  });

  it("9 a team can change its report until the match is confirmed", async () => {
    const m = M(3);
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    expect((await submit(A, m, 1, 0)).json.status).toBe("sent");
    expect((await submit(A, m, 2, 1)).json.status).toBe("sent"); // changed its mind
    expect(reportRows(m.id)).toBe(1);
    expect(q<any>(`select jsonb_agg(jsonb_build_object('a', score_a, 'b', score_b)) from public.tournament_match_reports where match_id = '${m.id}'`)[0]).toEqual({ a: 2, b: 1 });
    const mine = (await view(A)).json.matches.find((x: any) => x.id === m.id);
    expect(mine.my_report).toMatchObject({ own_score: 2, opp_score: 1 }); // the page can show what was sent and let them edit
    expect(mine.can_edit).toBe(true);
    const r = await submit(B, m, 1, 2);
    expect(r.json.status).toBe("confirmed");
    expect(official(m.id)).toEqual({ a: 2, b: 1, done: true }); // the edited score, not the first one
    expected.set(3, { sa: 2, sb: 1 });
    expect(mvpPushes(m.id)).toHaveLength(10);
  });

  it("10 a double tap saves one report; two phones at the same instant make one official result, one audit line and one set of pushes", async () => {
    const d = M(4);
    const A = byId.get(d.a)!;
    const body = { match_id: d.id, own_score: 1, opp_score: 0, goals: goals(A, d.n, 1), client_seq: ++seq };
    const [x, y, z] = await Promise.all([hit("POST", A.token, body), hit("POST", A.token, body), hit("POST", A.token, body)]);
    for (const r of [x, y, z]) expect(r.json).toMatchObject({ ok: true, status: "sent" });
    expect(reportRows(d.id)).toBe(1);

    for (const n of [5, 17, 18]) {
      const m = M(n);
      const P = byId.get(m.a)!;
      const Q = byId.get(m.b)!;
      const before = pushes.length;
      const [r1, r2] = await Promise.all([submit(P, m, 3, 1), submit(Q, m, 1, 3)]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expected.set(n, { sa: 3, sb: 1 });
      expect(official(m.id)).toEqual({ a: 3, b: 1, done: true });
      expect(auditCount("tournament_score_reported_by_teams", m.id)).toBe(1);
      expect(mvpPushes(m.id)).toHaveLength(10);
      expect(pushes.slice(before).filter((p) => p.data.kind === "tournament_mvp_vote")).toHaveLength(10);
      expect(goalRows(m.id)).toBe(4);
      expect(count(`select count(*) from public.tournament_group_members where team_id = '${P.id}' and wins = (select count(*) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' and winner_id = '${P.id}')`)).toBe(1);
      expect(await statusOf(P, m.id)).toBe("confirmed");
      expect(await statusOf(Q, m.id)).toBe("confirmed");
    }
    // finish match 4 the ordinary way
    const B = byId.get(d.b)!;
    expect((await submit(B, d, 0, 1)).json.status).toBe("confirmed");
    expected.set(4, { sa: 1, sb: 0 });
  });

  it("11 a retry after a failure goes through; a late older send never overwrites a newer edit", async () => {
    const m = M(6);
    const A = byId.get(m.a)!;
    const body = { match_id: m.id, own_score: 2, opp_score: 2, goals: goals(A, m.n, 2), client_seq: ++seq };
    psql("alter table public.tournament_match_reports rename to tournament_match_reports_off;");
    const down = await hit("POST", A.token, body);
    const downView = await hit("GET", A.token);
    psql("alter table public.tournament_match_reports_off rename to tournament_match_reports; notify pgrst, 'reload schema';");
    await new Promise((r) => setTimeout(r, 600));
    expect(down.status).toBeGreaterThanOrEqual(500);
    expect(down.json.ok).not.toBe(true); // never a success the server did not give
    expect(downView.status).toBeGreaterThanOrEqual(500);
    expect(reportRows(m.id)).toBe(0);
    const retry = await hit("POST", A.token, body); // the same body again, as the phone does
    expect(retry.json).toMatchObject({ ok: true, status: "sent" });
    expect(reportRows(m.id)).toBe(1);

    const m7 = M(7);
    const A7 = byId.get(m7.a)!;
    const newer = await submit(A7, m7, 1, 0, { seq: 9_000_000 });
    expect(newer.json).toMatchObject({ ok: true, stale: false });
    const late = await submit(A7, m7, 3, 3, { seq: 8_000_000 }); // an older edit arrives after the newer one
    expect(late.json).toMatchObject({ ok: true, stale: true });
    expect(q<any>(`select jsonb_agg(jsonb_build_object('a', score_a, 'b', score_b)) from public.tournament_match_reports where match_id = '${m7.id}'`)[0]).toEqual({ a: 1, b: 0 });
    // finish both matches so the day can continue
    expect((await submit(byId.get(m.b)!, m, 2, 2)).json.status).toBe("confirmed");
    expected.set(6, { sa: 2, sb: 2 });
    expect((await submit(byId.get(m7.b)!, m7, 0, 1)).json.status).toBe("confirmed");
    expected.set(7, { sa: 1, sb: 0 });
  });

  // ================= disagreements =================
  it("12 the teams disagree: nothing is saved, both see 'Waiting for the organizer', the organizer sees both side by side and accepts one in one tap", async () => {
    setPhase("disagree");
    const m = M(8);
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    const before = pushes.length;
    await submit(A, m, 2, 1);
    const r = await submit(B, m, 1, 1); // B says 1-1
    expect(r.json).toMatchObject({ ok: true, status: "waiting_organizer", official: null });
    expect(official(m.id).done).toBe(false);
    expect(goalRows(m.id)).toBe(0);
    expect(pushes.slice(before)).toHaveLength(0);
    expect(await statusOf(A, m.id)).toBe("waiting_organizer");
    expect(await statusOf(B, m.id)).toBe("waiting_organizer");

    const at = await attention();
    expect(at.status).toBe(200);
    const item = at.json.attention.find((i: any) => i.match_id === m.id);
    expect(item).toMatchObject({ kind: "differ", team_a: { id: A.id, name: A.name }, team_b: { id: B.id, name: B.name } });
    expect(item.reports).toHaveLength(2);
    const ra = item.reports.find((x: any) => x.captain_id === A.id);
    const rb = item.reports.find((x: any) => x.captain_id === B.id);
    expect([ra.score_a, ra.score_b]).toEqual([2, 1]);
    expect([rb.score_a, rb.score_b]).toEqual([1, 1]);
    expect(ra.scorers).toHaveLength(2);
    expect(rb.scorers).toHaveLength(1);

    for (const as of [regular.id, A.captain.id, null]) expect([401, 403]).toContain((await links("accept_report", { match_id: m.id, captain_id: A.id }, as)).status);
    const acc = await links("accept_report", { match_id: m.id, captain_id: A.id });
    expect(acc.status, JSON.stringify(acc.json)).toBe(200);
    expect(official(m.id)).toEqual({ a: 2, b: 1, done: true });
    expected.set(8, { sa: 2, sb: 1 });
    expect(goalRows(m.id)).toBe(3); // A's two, and B's one (B said it scored 1, which is the official 1)
    expect(mvpPushes(m.id)).toHaveLength(10);
    const a = q<any>(`select jsonb_agg(jsonb_build_object('actor', actor_id, 'detail', detail)) from public.admin_audit_log where action = 'tournament_score_report_accepted' and detail->>'match_id' = '${m.id}'`)[0];
    expect(a).toMatchObject({ actor: ADMIN, detail: { accepted_captain_id: A.id, score_a: 2, score_b: 1, reports_received: 2 } });
    expect(await statusOf(B, m.id)).toBe("confirmed");
    expect((await attention()).json.attention.some((i: any) => i.match_id === m.id)).toBe(false);
    expect((await links("accept_report", { match_id: m.id, captain_id: A.id })).status).toBe(409); // already official
  });

  it("13 a disagreement can also end by a team fixing its own report, or by the organizer typing the score", async () => {
    const m = M(9);
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    await submit(A, m, 3, 0);
    expect((await submit(B, m, 1, 3)).json.status).toBe("waiting_organizer"); // B says A scored 3 but B scored 1: only the second score differs
    expect((await submit(B, m, 0, 3)).json.status).toBe("confirmed"); // B corrected its report: they agree
    expected.set(9, { sa: 3, sb: 0 });
    expect(official(m.id)).toEqual({ a: 3, b: 0, done: true });

    const o = M(10);
    await submit(byId.get(o.a)!, o, 4, 0);
    expect((await submit(byId.get(o.b)!, o, 1, 0)).json.status).toBe("waiting_organizer");
    expect((await attention()).json.attention.find((i: any) => i.match_id === o.id).kind).toBe("differ");
    expect((await web(o.id, 1, 1)).status).toBe(200); // the organizer's own score
    expected.set(10, { sa: 1, sb: 1 });
    expect(official(o.id)).toEqual({ a: 1, b: 1, done: true });
    expect(count(`select count(*) from public.admin_audit_log where action = 'tournament_score_entered' and detail->>'match_id' = '${o.id}' and (detail->>'team_reports_on_file')::int = 2`)).toBe(1);
    expect((await attention()).json.attention.some((i: any) => i.match_id === o.id)).toBe(false);
    expect(await statusOf(byId.get(o.a)!, o.id)).toBe("confirmed");
    expect((await view(byId.get(o.a)!)).json.matches.find((x: any) => x.id === o.id).official).toEqual({ own: 1, opp: 1 });
  });

  it("14 only one team reports: it waits during the slot, becomes a one-tap pending report once the slot is over", async () => {
    setPhase("single");
    const m = M(11);
    const A = byId.get(m.a)!;
    await submit(A, m, 2, 0);
    expect(official(m.id).done).toBe(false);
    let item = (await attention()).json.attention.find((i: any) => i.match_id === m.id);
    expect(item.kind).toBe("single_waiting"); // the slot is not over: nothing to chase yet
    psql(`update public.tournament_matches set scheduled_at = now() - interval '1 hour' where id = '${m.id}'`);
    item = (await attention()).json.attention.find((i: any) => i.match_id === m.id);
    expect(item.kind).toBe("single_pending");
    expect(item.reports).toHaveLength(1);
    expect(await statusOf(byId.get(m.b)!, m.id)).toBe("other_sent");
    const acc = await links("accept_report", { match_id: m.id, captain_id: A.id });
    expect(acc.status, JSON.stringify(acc.json)).toBe(200);
    expected.set(11, { sa: 2, sb: 0 });
    expect(official(m.id)).toEqual({ a: 2, b: 0, done: true });
    expect(goalRows(m.id)).toBe(2); // only the reporting team's scorers: the other team named none
    expect(mvpPushes(m.id)).toHaveLength(10);

    const o = M(12);
    await submit(byId.get(o.b)!, o, 1, 1); // only B reports, and the organizer types the score instead
    expect((await web(o.id, 1, 1)).status).toBe(200);
    expected.set(12, { sa: 1, sb: 1 });
    expect(await statusOf(byId.get(o.b)!, o.id)).toBe("confirmed");
  });

  // ================= after confirmation =================
  it("15 after confirmation a team cannot change the score; the organizer's edit wins, is logged, and is what teams then see", async () => {
    setPhase("locked");
    const m = M(13);
    const A = byId.get(m.a)!;
    const B = byId.get(m.b)!;
    await bothAgree(m, 1, 0);
    const before = q<any>(`select jsonb_agg(jsonb_build_object('t', captain_id, 'a', score_a, 'b', score_b, 'seq', client_seq) order by captain_id) from public.tournament_match_reports where match_id = '${m.id}'`)[0];
    for (const [t, own, opp] of [[A, 5, 0], [B, 0, 5], [A, 1, 0]] as const) {
      const r = await submit(t, m, own, opp);
      expect(r.status).toBe(409);
      expect(r.json.code).toBe("confirmed");
      expect(r.json.error).toMatch(/already confirmed/);
    }
    expect(official(m.id)).toEqual({ a: 1, b: 0, done: true });
    expect(q<any>(`select jsonb_agg(jsonb_build_object('t', captain_id, 'a', score_a, 'b', score_b, 'seq', client_seq) order by captain_id) from public.tournament_match_reports where match_id = '${m.id}'`)[0]).toEqual(before);

    expect((await web(m.id, 3, 0)).status).toBe(200); // the organizer corrects it
    expected.set(13, { sa: 3, sb: 0 });
    expect(official(m.id)).toEqual({ a: 3, b: 0, done: true });
    expect(count(`select count(*) from public.admin_audit_log where action = 'tournament_score_entered' and detail->>'match_id' = '${m.id}' and detail->>'replaced_an_official_score' = 'true'`)).toBe(1);
    expect((await view(A)).json.matches.find((x: any) => x.id === m.id).official).toEqual({ own: 3, opp: 0 });
    expect((await submit(A, m, 0, 0)).status).toBe(409);
    expect(official(m.id)).toEqual({ a: 3, b: 0, done: true });
  });

  // ================= ratings =================
  it("16 rated: a score the teams agreed rates exactly like one the organizer typed", async () => {
    setPhase("rated");
    const viaTeams = M(14);
    await bothAgree(viaTeams, 4, 1);
    const viaAdmin = M(15);
    expect((await web(viaAdmin.id, 4, 1)).status).toBe(200);
    expected.set(15, { sa: 4, sb: 1 });
    const shape = (id: string) => q<any>(`select jsonb_agg(jsonb_build_object('runs', (select count(*) from public.tournament_match_runs r where r.match_id = '${id}'), 'rating', (select jsonb_agg(jsonb_build_object('counted', counted, 'reason', reason)) from public.tournament_match_rating g where g.match_id = '${id}')))`)[0];
    const t = shape(viaTeams.id);
    const a = shape(viaAdmin.id);
    expect(t.runs).toBe(1);
    expect(a.runs).toBe(1);
    expect(t.rating).toEqual(a.rating); // counted or not, and why, is identical
    expect(t.rating).toHaveLength(1);
    observed.ratedShape = t;
  });

  it("16b not rated: a small tournament that is not rated moves nobody's rating, whether the teams or the organizer enter the score", async () => {
    const uCaps = [extra[0]!, extra[5]!];
    const uPlayers = [extra.slice(1, 5), extra.slice(6, 10)];
    const mk = await adm("create", { title: "Unrated Cup", slug: "frost-cup-reports-unrated", target_teams: 8, official_threshold: 8, max_teams: 12, start_at: easternIn(31, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    const u = mk.json.tournament.id as string;
    expect((await adm("set_payment_options", { tournament_id: u, payment_mode: "manual", payment_instructions: "pay the organizer" })).status).toBe(200);
    expect((await adm("set_travel_range", { tournament_id: u, anyone: true })).status).toBe(200);
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const add = await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_team", tournament_id: u, user_id: uCaps[i]!.id, team_name: `Unrated ${i + 1}`, captain_name: uCaps[i]!.display } });
      expect(add.status, JSON.stringify(add.json)).toBe(200);
      ids.push(add.json.captain_id);
      for (const p of uPlayers[i]!) expect((await call(toolsRoute.POST, "POST", "/api/admin/tournaments/team-tools", { as: ADMIN, admin: true, body: { action: "add_player", captain_id: add.json.captain_id, user_id: p.id } })).status).toBe(200);
      expect((await adm("mark_captain_paid", { tournament_id: u, captain_id: add.json.captain_id })).status).toBe(200);
    }
    expect(psql(`select rated::text from public.tournaments where id = '${u}'`)[0]).toBe("false");
    // two group matches, put in by hand (the schedule import needs 8 teams)
    psql(`
      insert into public.tournament_groups (tournament_id, group_name) values ('${u}', 'A');
      insert into public.tournament_group_members (group_id, tournament_id, team_id) select (select id from public.tournament_groups where tournament_id = '${u}'), '${u}', x from unnest(array['${ids[0]}','${ids[1]}']::uuid[]) x;
      insert into public.tournament_matches (tournament_id, stage, group_name, match_number, round_number, team_a_id, team_b_id, scheduled_at) values
        ('${u}', 'group', 'A', 1, 1, '${ids[0]}', '${ids[1]}', now() + interval '30 days'), ('${u}', 'group', 'A', 2, 2, '${ids[0]}', '${ids[1]}', now() + interval '30 days 10 minutes');
    `);
    const ratingsBefore = psql(`select user_id || ':' || score from public.player_ratings where user_id = any(array[${extra.map((p) => `'${p.id}'`).join(",")}]::uuid[]) order by user_id`);
    expect(ratingsBefore).toHaveLength(10);
    const lk = await call(reportsAdmin.POST, "POST", "/api/admin/tournaments/team-reports", { as: ADMIN, admin: true, body: { action: "ensure_links", tournament_id: u } });
    expect(lk.json.links).toHaveLength(2);
    const [m1, m2] = psql(`select id from public.tournament_matches where tournament_id = '${u}' order by match_number`);
    const tok = (i: number) => lk.json.links.find((l: any) => l.captain_id === ids[i]).token as string;
    const rk = async (i: number) => (await hit("GET", tok(i), undefined, { team: null, scanIt: false, ip: `10.4.0.${i}` })).json.roster.map((p: any) => ({ key: p.key }));
    const k0 = await rk(0);
    const k1 = await rk(1);
    const push0 = pushes.length;
    const post = (i: number, matchId: string, own: number, opp: number, keys: any[]) => hit("POST", tok(i), { match_id: matchId, own_score: own, opp_score: opp, goals: keys.slice(0, own), client_seq: ++seq }, { team: null, scanIt: false, ip: `10.4.0.${i}` });
    await post(0, m1!, 2, 1, k0);
    expect((await post(1, m1!, 1, 2, k1)).json.status).toBe("confirmed");
    expect((await call(bracketAdmin.POST, "POST", "/api/admin/tournaments/bracket", { as: ADMIN, admin: true, body: buildLogScoreBody(u, { id: m2!, stage: "group" }, { scoreA: "3", scoreB: "0", goals: [], penaltyWinner: null }, false) })).status).toBe(200);
    expect(psql(`select count(*) from public.tournament_matches where tournament_id = '${u}' and completed_at is not null`)[0]).toBe("2");
    expect(psql(`select count(*) from public.tournament_match_runs where match_id in ('${m1}', '${m2}')`)[0]).toBe("0"); // nothing was rated, by either route
    expect(psql(`select user_id || ':' || score from public.player_ratings where user_id = any(array[${extra.map((p) => `'${p.id}'`).join(",")}]::uuid[]) order by user_id`)).toEqual(ratingsBefore);
    expect(pushes.slice(push0).filter((p) => p.data.kind === "tournament_mvp_vote" && p.data.match_id === m1)).toHaveLength(10);
    expect(pushes.slice(push0).filter((p) => p.data.kind === "tournament_mvp_vote" && p.data.match_id === m2)).toHaveLength(10);
  });

  // ================= the rest of the day =================
  it("17 the other matches: every team reports from its own link, some second-named teams first, some with an own goal", async () => {
    setPhase("day");
    const left = ms.filter((m) => !expected.has(m.n));
    expect(left.length).toBeGreaterThan(10);
    const before = pushes.length;
    for (const m of left) {
      const [sa, sb] = scoreFor(scoreRand);
      const { r1, r2 } = await bothAgree(m, sa, sb, { bFirst: m.n % 2 === 0, other: m.n % 4 === 0 });
      expect(r1.status).toBe(200);
      expect(r2.json).toMatchObject({ ok: true, status: "confirmed" });
      expect(official(m.id)).toEqual({ a: sa, b: sb, done: true });
      const named = (sa - (m.n % 4 === 0 && sa > 0 ? 1 : 0)) + (sb - (m.n % 4 === 0 && sb > 0 ? 1 : 0));
      expect(goalRows(m.id), `match ${m.n}`).toBe(named); // "Own goal / other" counts in the score and makes no scorer row
      expect(mvpPushes(m.id)).toHaveLength(10);
    }
    // the only pushes the teams' reports caused are the Match MVP votes, as with the organizer's own entry
    expect(pushes.slice(before).every((p) => p.data.kind === "tournament_mvp_vote")).toBe(true);
    observed.matchesFromReports = left.length;
  });

  it("18 all 33 matches are official, the table matches an independent calculation, and nothing is waiting for the organizer", async () => {
    expect(expected.size).toBe(33);
    for (const m of ms) {
      const e = expected.get(m.n)!;
      expect(official(m.id), `match ${m.n}`).toEqual({ a: e.sa, b: e.sb, done: true });
    }
    const t = table([...byId.keys()], ms.map((m) => ({ a: m.a, b: m.b, sa: expected.get(m.n)!.sa, sb: expected.get(m.n)!.sb })));
    const rows = q<any>(`select jsonb_agg(jsonb_build_object('team', team_id, 'pts', points, 'gf', goals_for, 'ga', goals_against, 'w', wins, 'd', draws, 'l', losses)) from public.tournament_group_members where tournament_id = '${tid}'`);
    expect(rows).toHaveLength(11);
    for (const r of rows) {
      const e = t.get(r.team)!;
      expect({ pts: r.pts, gf: r.gf, ga: r.ga, w: r.w, d: r.d, l: r.l }).toEqual({ pts: e.pts, gf: e.gf, ga: e.ga, w: e.w, d: e.d, l: e.l });
    }
    expect((await attention()).json.attention).toEqual([]);
    expect(count(`select count(*) from public.tournament_matches where tournament_id = '${tid}' and stage = 'group' and completed_at is not null`)).toBe(33);
    observed.teamsAudit = count(`select count(*) from public.admin_audit_log where action = 'tournament_score_reported_by_teams'`);
  });

  it("19 knockout matches stay organizer-only: no team can report one, and its page shows only group matches", async () => {
    setPhase("knockout");
    const ko = await brk("generate_knockout");
    expect(ko.status, JSON.stringify(ko.json)).toBe(200);
    const koMatches = q<any>(`select jsonb_agg(jsonb_build_object('id', id, 'a', team_a_id, 'b', team_b_id)) from public.tournament_matches where tournament_id = '${tid}' and stage <> 'group' and team_a_id is not null`);
    expect(koMatches.length).toBeGreaterThan(0);
    const k = koMatches.find((x: any) => x.b)!;
    const T = byId.get(k.a)!;
    const r = await hit("POST", T.token, { match_id: k.id, own_score: 1, opp_score: 0, goals: [{ other: true }], client_seq: ++seq });
    expect(r.status).toBe(404);
    expect(r.json.code).toBe("no_such_match");
    expect(reportRows(k.id)).toBe(0);
    expect((await view(T)).json.matches).toHaveLength(6);
  });

  // ================= links, again =================
  it("20 a new link kills the old one at once and leaves every other team's link alone; an admin can only do it", async () => {
    setPhase("regen");
    const T = teams[3]!;
    const old = T.token;
    for (const as of [regular.id, T.captain.id, null]) expect([401, 403]).toContain((await links("regenerate_link", { captain_id: T.id }, as)).status);
    expect((await view(T)).status).toBe(200);
    const r = await links("regenerate_link", { captain_id: T.id });
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json.link.token).not.toBe(old);
    T.token = r.json.link.token;
    expect((await hit("GET", old, undefined, { ip: T.ip, team: null })).status).toBe(404);
    expect((await hit("POST", old, { match_id: ms[0]!.id, own_score: 0, opp_score: 0, goals: [], client_seq: 1 }, { ip: T.ip, team: null })).status).toBe(404);
    expect((await view(T)).status).toBe(200);
    expect((await view(teams[4]!)).status).toBe(200);
    expect((await links("ensure_links")).json.links.find((l: any) => l.captain_id === T.id).token).toBe(T.token);
    expect(count(`select count(*) from public.tournament_report_links where captain_id = '${T.id}' and token_version = 2 and rotated_at is not null`)).toBe(1);
    expect(count(`select count(*) from public.admin_audit_log where action = 'tournament_report_link_regenerated' and actor_id = '${ADMIN}'`)).toBe(1);
    expect((await links("regenerate_link", { captain_id: "00000000-0000-4000-8000-000000000001" })).status).toBe(404);
  });

  it("21 a team that is no longer approved loses its link", async () => {
    const T = teams[5]!;
    psql(`update public.tournament_captains set status = 'cancelled' where id = '${T.id}'`);
    expect((await view(T)).status).toBe(404);
    psql(`update public.tournament_captains set status = 'payment_received' where id = '${T.id}'`);
    expect((await view(T)).status).toBe(200);
  });

  it("22 wrong guesses are limited per address, and one link cannot be hammered", async () => {
    setPhase("limits");
    (globalThis as any).__ctpickup_rateLimitCounters?.clear();
    const T = teams[0]!;
    let blockedAt = -1;
    for (let i = 0; i < 30; i++) {
      const r = await hit("GET", `${"abcdefghij".repeat(5)}`.slice(0, 40) + String(100 + i), undefined, { ip: "6.6.6.6", team: null });
      if (r.status === 429 && blockedAt < 0) blockedAt = i;
      expect([404, 429]).toContain(r.status);
    }
    expect(blockedAt).toBe(20); // twenty wrong guesses are answered, the next is refused
    const blocked = await hit("GET", T.token, undefined, { ip: "6.6.6.6", team: T });
    expect(blocked.status).toBe(429);
    expect(blocked.json.code).toBe("slow_down");
    expect((await hit("GET", T.token, undefined, { ip: "6.6.6.7", team: T })).status).toBe(200); // another phone is fine
    (globalThis as any).__ctpickup_rateLimitCounters?.clear();
    let tooMany = -1;
    for (let i = 0; i < 130; i++) {
      const r = await hit("GET", T.token, undefined, { ip: `5.5.${Math.floor(i / 200)}.${i % 200}`, team: T, scanIt: false });
      if (r.status === 429) {
        tooMany = i;
        break;
      }
    }
    expect(tooMany).toBe(120);
    (globalThis as any).__ctpickup_rateLimitCounters?.clear();
    observed.rateLimit = { wrongGuessesAllowed: blockedAt, readsPerLinkPerMinute: tooMany };
  });
});
