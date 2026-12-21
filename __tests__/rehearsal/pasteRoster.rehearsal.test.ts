/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON in these tests */
import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT_FOR_LINE, FROST_CUP_ROSTERS, FROST_CUP_ROSTER_TEXT } from "../fixtures/frostCupRosters";
import { REHEARSAL_ENABLED, psql, pushes, startStack, stopStack } from "./stack";
import { ADMIN, call, easternIn, person, resetWorld, rng, seedAdmin, seedPeople, setPhase, type Person } from "./day";

/**
 * Paste roster with the REAL route, real PostgREST and real Postgres with production's constraints: all 11 Frost Cup rosters (including the
 * Dawgs FC roster with Tristan Gonzales v the account Tristan Gonzalez) pasted in one go. Captains are fake people; every roster line gets an
 * account made from the fixture (short forms, accents, a quoted nickname), except KKB (no account) and the Tristan misspelling.
 */
describe.skipIf(!REHEARSAL_ENABLED)("paste roster, 11 Frost Cup teams (real Postgres)", { timeout: 300000 }, () => {
  let tools: typeof import("@/app/api/admin/tournaments/team-tools/route");
  let adminRoute: any;
  let tid = "";
  const rand = rng(77);
  const captains: Person[] = Array.from({ length: 11 }, (_, i) => person(2000 + i, rand));
  const regular = person(2100, rand);
  const lineAccount = new Map<string, Person>();
  const rosterPeople: Person[] = [];
  let n = 2200;
  for (const r of FROST_CUP_ROSTERS) {
    for (const typed of r.players) {
      const spec = typed in ACCOUNT_FOR_LINE ? ACCOUNT_FOR_LINE[typed] : (() => { const [first, ...rest] = typed.split(" "); return { first: first!, last: rest.join(" "), username: `${first}${rest.join("")}`.toLowerCase().replace(/[^a-z]/g, "") }; })();
      if (!spec) continue; // KKB: nobody has this account
      const p = person(n++, rand);
      Object.assign(p, { first: spec.first, last: spec.last, username: spec.username, display: `${spec.first} ${spec.last}`, short: `${spec.first} ${spec.last[0]}.` });
      lineAccount.set(typed, p);
      rosterPeople.push(p);
    }
  }
  const post = (body: Record<string, unknown>, as: string | null = ADMIN) => call(tools.POST, "POST", "/api/admin/tournaments/team-tools", { as, body, admin: true });
  const preview = (text: string, picks?: Record<string, string>, as: string | null = ADMIN) => post({ action: "paste_roster_preview", tournament_id: tid, text, picks }, as);
  const apply = (text: string, picks?: Record<string, string>, as: string | null = ADMIN) => post({ action: "paste_roster_apply", tournament_id: tid, text, picks }, as);
  const count = (sql: string) => Number(psql(sql)[0]);
  const teamCount = (team: string) => count(`select count(*) from public.tournament_roster r join public.tournament_captains c on c.id = r.captain_id where c.team_name = '${team.replace(/'/g, "''")}' and c.tournament_id = '${tid}'`);
  const tristanLine = FROST_CUP_ROSTER_TEXT.split("\n").findIndex((l) => l === "Tristan Gonzales") + 1;

  beforeAll(async () => {
    await startStack();
    resetWorld();
    psql("truncate public.tournament_roster"); // resetWorld leaves old roster rows from earlier runs; these tests count every row
    seedAdmin();
    seedPeople([...captains, regular, ...rosterPeople]);
    tools = await import("@/app/api/admin/tournaments/team-tools/route");
    adminRoute = await import("@/app/api/admin/tournaments/route");
    setPhase("paste roster");
    const mk = await call(adminRoute.POST, "POST", "/api/admin/tournaments", { as: ADMIN, admin: true, body: { action: "create", title: "Paste Cup", slug: "paste-cup", target_teams: 11, official_threshold: 8, max_teams: 12, start_at: easternIn(30, "10:00"), registration_deadline: easternIn(20, "23:00"), venue: "New Haven SoccerRoof", venue_zip_code: "06511", service_region: "CT", min_roster_players: 5 } });
    expect(mk.status, JSON.stringify(mk.json)).toBe(200);
    tid = mk.json.tournament.id;
    for (const [i, r] of FROST_CUP_ROSTERS.entries()) {
      const t = await post({ action: "add_team", tournament_id: tid, user_id: captains[i]!.id, team_name: r.team, captain_name: captains[i]!.display });
      expect(t.status, JSON.stringify(t.json)).toBe(200);
    }
    pushes.length = 0;
  }, 240000);
  afterAll(stopStack);

  it("only an admin can preview or apply", async () => {
    expect((await preview(FROST_CUP_ROSTER_TEXT, undefined, regular.id)).status).toBe(403);
    expect((await apply(FROST_CUP_ROSTER_TEXT, undefined, regular.id)).status).toBe(403);
    expect((await preview(FROST_CUP_ROSTER_TEXT, undefined, null)).status).toBe(401);
    expect(count("select count(*) from public.tournament_roster")).toBe(0);
  });

  it("the preview of all 11 rosters saves nothing, names every account, and leaks nothing private", async () => {
    const total = FROST_CUP_ROSTERS.reduce((a, r) => a + r.players.length, 0);
    const r = await preview(FROST_CUP_ROSTER_TEXT);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    const p = r.json.preview;
    expect(p.rows).toHaveLength(total);
    expect(p.unknown_teams).toEqual([]);
    expect(p.counts).toMatchObject({ will_add: total - 3, one_name: 2, no_account: 1 });
    const byTyped = Object.fromEntries(p.rows.map((x: any) => [x.typed, x]));
    expect(byTyped['Antony "Tony" Recinos']).toMatchObject({ status: "will_add", username: "tonyrecinos" });
    expect(byTyped["Gabriel Chávez"]).toMatchObject({ status: "will_add", username: "gabrielchavez" });
    expect(byTyped["Mo Kane"]).toMatchObject({ status: "will_add", username: "mohammedkane" });
    expect(byTyped["Abraham"].status).toBe("one_name");
    expect(byTyped["KKB"].status).toBe("one_name");
    // Tristan Gonzales: the closest account is spelled differently, so it is offered, never added by itself
    expect(byTyped["Tristan Gonzales"].status).toBe("no_account");
    expect(byTyped["Tristan Gonzales"].suggestions[0]).toMatchObject({ username: "tristanjgonzalez", name: "Tristan Gonzalez" });
    expect(count("select count(*) from public.tournament_roster")).toBe(0);
    expect(count("select count(*) from public.admin_audit_log where action like 'admin_%roster%'")).toBe(0);
    const text = JSON.stringify(r.json);
    for (const bad of ["ig_handle_", "instagram", "email", "score", "reliability", "payment", "expo_push", "ExponentPushToken"]) expect(text.toLowerCase(), `leaked ${bad}`).not.toContain(bad.toLowerCase());
  });

  it("a wrong team name is reported with the real team names and nothing is guessed", async () => {
    const r = await preview("Dawgs F.C.\nTristan Gonzalez\n\nMozz FC\nDren Dobruna");
    expect(r.json.preview.rows.map((x: any) => x.status)).toEqual(["team_not_found", "will_add"]);
    expect(r.json.preview.unknown_teams).toEqual(["Dawgs F.C."]);
    expect(r.json.preview.available_teams).toEqual(expect.arrayContaining(["Dawgs FC", "Mozz FC"]));
  });

  it("Add saves everyone marked 'will be added' (the Tristan line only after the pick), accepted, no push, one history line each plus one bulk", async () => {
    const total = FROST_CUP_ROSTERS.reduce((a, r) => a + r.players.length, 0);
    // without a pick the Tristan line and the two one-name lines stay out
    const picks = { [String(tristanLine)]: lineAccount.get("Tristan Gonzales")!.id };
    const r = await apply(FROST_CUP_ROSTER_TEXT, picks);
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(r.json).toMatchObject({ ok: true, added: total - 2, failed: 0, bulk_audit: true });
    expect(r.json.message).toBe(`Added ${total - 2} people to 11 teams. 2 lines were skipped. Nobody was notified.`);
    expect(count("select count(*) from public.tournament_roster where status = 'accepted'")).toBe(total - 2);
    expect(count("select count(*) from public.tournament_roster where status <> 'accepted'")).toBe(0);
    expect(count("select count(*) from public.admin_audit_log where action = 'admin_add_roster_player'")).toBe(total - 2);
    expect(count("select count(*) from public.admin_audit_log where action = 'admin_paste_roster'")).toBe(1);
    expect(pushes).toEqual([]);
    // Dawgs FC: the captain plus nine = exactly the cap of 10
    expect(teamCount("Dawgs FC")).toBe(9);
    expect(count(`select count(*) from public.tournament_roster r join public.profiles p on p.id = r.user_id where p.username = 'tristanjgonzalez' and r.status = 'accepted'`)).toBe(1);
    // nobody was added for the two one-name lines
    expect(count("select count(*) from public.tournament_roster r join public.profiles p on p.id = r.user_id where p.username = 'abrahamokafor'")).toBe(0);
    for (const rr of FROST_CUP_ROSTERS) expect(teamCount(rr.team), rr.team).toBe(rr.players.filter((t) => t !== "Abraham" && t !== "KKB").length);
  });

  it("pasting the same text again adds nothing and writes no new history lines", async () => {
    const before = count("select count(*) from public.admin_audit_log");
    const picks = { [String(tristanLine)]: lineAccount.get("Tristan Gonzales")!.id };
    const r = await apply(FROST_CUP_ROSTER_TEXT, picks);
    expect(r.json).toMatchObject({ ok: true, added: 0, failed: 0 });
    expect(count("select count(*) from public.admin_audit_log")).toBe(before);
    const p = await preview(FROST_CUP_ROSTER_TEXT, picks);
    expect(p.json.preview.counts.will_add).toBe(0);
    expect(p.json.preview.counts.already_on_team).toBe(FROST_CUP_ROSTERS.reduce((a, rr) => a + rr.players.length, 0) - 2);
  });

  it("a full team refuses the next person; a player on another team is refused naming it", async () => {
    const extra = person(2900, rand);
    seedPeople([extra]);
    const full = await preview(`Dawgs FC\n${extra.first} ${extra.last}`);
    expect(full.json.preview.rows[0].status).toBe("roster_full");
    const other = await preview(`Taka Taka\n${lineAccount.get("Mo Kane")!.first} Kane`);
    expect(other.json.preview.rows[0]).toMatchObject({ status: "other_team", other_team: "Mandem" });
    const a = await apply(`Dawgs FC\n${extra.first} ${extra.last}\n\nTaka Taka\nMohammed Kane`);
    expect(a.json).toMatchObject({ ok: true, added: 0 });
    expect(teamCount("Dawgs FC")).toBe(9);
  });
});
