import { describe, expect, it } from "vitest";
import { makeDb, fakeClient } from "../helpers/fakeSupabase";
import { FROST_CUP_ROSTERS, FROST_CUP_ROSTER_TEXT } from "../fixtures/frostCupRosters";
import { FROST_CUP_TEAMS } from "../fixtures/frostCupSchedule";
import { addButtonLabel, buildPreview, normalizeName, parsePaste, parsePlayerLine, similarAccounts, type ProfileLite } from "@/lib/tournament/pasteRoster";
import { applyPasteRoster, previewPasteRoster } from "@/lib/tournament/pasteRosterServer";
import type { PanelTeam } from "@/lib/tournament/adminTeamRoster";

const prof = (id: string, first: string, last: string, username = `${first}${last}`.toLowerCase()): ProfileLite => ({ id, first_name: first, last_name: last, username });
const team = (id: string, name: string, over: Partial<PanelTeam> = {}): PanelTeam => ({ captain_id: id, team_name: name, captain: "Cap", paid: false, approved: true, closed: false, players: 1, cap: 10, members: [{ user_id: `cap-${id}`, name: "Cap", is_captain: true, status: "captain" }], ...over });
const run = (text: string, teams: PanelTeam[], profiles: ProfileLite[], picks?: Record<string, string>) => buildPreview({ blocks: parsePaste(text, teams.map((t) => t.team_name)).blocks, teams, profiles, picks });

describe("parsing", () => {
  it("splits team blocks, drops a quoted nickname and a bullet, and keeps one-name lines", () => {
    const { blocks } = parsePaste(FROST_CUP_ROSTER_TEXT, [...FROST_CUP_TEAMS]);
    expect(blocks.map((b) => b.header)).toEqual(FROST_CUP_ROSTERS.map((r) => r.team));
    expect(blocks.map((b) => b.players.length)).toEqual(FROST_CUP_ROSTERS.map((r) => r.players.length));
    expect(parsePlayerLine('Antony "Tony" Recinos', 5)).toMatchObject({ first: "Antony", last: "Recinos", oneName: false });
    expect(parsePlayerLine("  1.  Sam   De  la Cruz ", 1)).toMatchObject({ first: "Sam", last: "De la Cruz" });
    expect(parsePlayerLine("Abraham", 1)).toMatchObject({ first: "Abraham", last: "", oneName: true });
  });
  it("a first line that is not a team name is an unknown team; a blank line starts a new team", () => {
    const { blocks } = parsePaste("Mozz FCC\nAl Vaz\n\nMozz FC\nBo Li", ["Mozz FC"]);
    expect(blocks.map((b) => b.header)).toEqual(["Mozz FCC", "Mozz FC"]);
  });
  it("refuses far too much text", () => {
    expect(parsePaste("x".repeat(30000), []).error).toMatch(/too much text/);
  });
});

describe("matching", () => {
  const teams = [team("t1", "Alphas")];
  it("ignores case, extra spaces and accents (Chavez = Chávez)", () => {
    expect(normalizeName("  CHÁVEZ ")).toBe("chavez");
    const r = run("Alphas\n  gabriel   CHÁVEZ", teams, [prof("p1", "Gabriel", "Chavez")]);
    expect(r.rows[0]).toMatchObject({ status: "will_add", user_id: "p1" });
    const r2 = run("Alphas\nGabriel Chavez", teams, [prof("p1", "Gabriel", "Chávez")]);
    expect(r2.rows[0]).toMatchObject({ status: "will_add" });
  });
  it.each([
    ["Sam", "Samuel"], ["Mo", "Mohammed"], ["Matt", "Matthew"], ["Mathew", "Matt"], ["Josh", "Joshua"], ["Tony", "Anthony"], ["Antony", "Tony"], ["Danny", "Daniel"],
    ["Nick", "Nicolas"], ["Will", "William"], ["Joey", "Joseph"], ["Gabe", "Gabriel"], ["Nate", "Nathan"], ["Tommy", "Thomas"], ["Jack", "John"],
  ])("%s finds an account called %s", (typed, account) => {
    expect(run(`Alphas\n${typed} Test`, teams, [prof("p1", account, "Test")]).rows[0]).toMatchObject({ status: "will_add" });
  });
  it("JP stays JP and is not John Paul", () => {
    expect(run("Alphas\nJP Lockwood", teams, [prof("p1", "John", "Lockwood")]).rows[0]!.status).toBe("no_account");
    expect(run("Alphas\nJP Lockwood", teams, [prof("p1", "JP", "Lockwood")]).rows[0]!.status).toBe("will_add");
  });
  it("two accounts with the same name is never added automatically", () => {
    const r = run("Alphas\nAlex Vaz", teams, [prof("p1", "Alex", "Vaz", "alexv1"), prof("p2", "Alex", "Vaz", "alexv2")]);
    expect(r.rows[0]).toMatchObject({ status: "several_accounts" });
    expect(r.rows[0]!.candidates!.map((c) => c.username).sort()).toEqual(["alexv1", "alexv2"]);
    expect(r.rows[0]!.user_id).toBeUndefined();
    expect(r.will_add).toBe(0);
  });
  it("a one-name line is reported, with suggestions, and never added", () => {
    const r = run("Alphas\nAbraham", teams, [prof("p1", "Abraham", "Okafor")]);
    expect(r.rows[0]).toMatchObject({ status: "one_name" });
    expect(r.rows[0]!.suggestions![0]).toMatchObject({ user_id: "p1" });
    expect(r.will_add).toBe(0);
  });
  it("a wrong team name is reported with the real names and never guessed", () => {
    const r = run("Alfas\nSam Test\n\nAlphas\nBo Li", teams, [prof("p1", "Sam", "Test"), prof("p2", "Bo", "Li")]);
    expect(r.rows.map((x) => x.status)).toEqual(["team_not_found", "will_add"]);
    expect(r.unknown_teams).toEqual(["Alfas"]);
    expect(r.available_teams).toEqual(["Alphas"]);
  });
  it("Tristan Gonzales: the account Tristan Gonzalez (tristanjgonzalez) is offered as a similar account, not added", () => {
    const profiles = [prof("g1", "Tristan", "Gonzalez", "tristanjgonzalez"), prof("g2", "Maria", "Gonzales", "mariag"), prof("g3", "Zed", "Other")];
    const r = run("Alphas\nTristan Gonzales", teams, profiles);
    expect(r.rows[0]).toMatchObject({ status: "no_account" });
    expect(r.rows[0]!.suggestions![0]).toEqual({ user_id: "g1", name: "Tristan Gonzalez", username: "tristanjgonzalez" });
    expect(r.rows[0]!.suggestions!.length).toBeLessThanOrEqual(3);
    expect(r.rows[0]!.suggestions!.map((s) => s.user_id)).not.toContain("g3");
    const picked = run("Alphas\nTristan Gonzales", teams, profiles, { "2": "g1" });
    expect(picked.rows[0]).toMatchObject({ status: "will_add", user_id: "g1", username: "tristanjgonzalez" });
    expect(similarAccounts(profiles, "Tristan", "Gonzales")[0]!.username).toBe("tristanjgonzalez");
  });
});

describe("what happens to each line", () => {
  const people = [prof("a", "Ann", "One"), prof("b", "Bob", "Two"), prof("c", "Cy", "Three"), prof("d", "Di", "Four")];
  it("already on this team (captain, accepted) is skipped; on another team is refused naming it; listed twice is skipped", () => {
    const teams = [
      team("t1", "Alphas", { players: 3, members: [{ user_id: "cap-t1", name: "Cap", is_captain: true, status: "captain" }, { user_id: "a", name: "Ann", is_captain: false, status: "accepted" }, { user_id: "d", name: "Di", is_captain: false, status: "invited" }] }),
      team("t2", "Betas", { members: [{ user_id: "b", name: "Bob", is_captain: true, status: "captain" }] }),
    ];
    const r = run("Alphas\nAnn One\nBob Two\nCy Three\nCy Three\nDi Four\n\nBetas\nCy Three", teams, people);
    expect(r.rows.map((x) => x.status)).toEqual(["already_on_team", "other_team", "will_add", "listed_twice", "will_add", "other_team"]);
    expect(r.rows[1]!.other_team).toBe("Betas");
    expect(r.rows[5]!.other_team).toBe("Alphas");
    expect(r.rows[4]!.note).toMatch(/accepted/);
  });
  it("the captain of this team is skipped quietly", () => {
    const teams = [team("t1", "Alphas", { members: [{ user_id: "a", name: "Ann", is_captain: true, status: "captain" }] })];
    expect(run("Alphas\nAnn One", teams, people).rows[0]!.status).toBe("already_on_team");
  });
  it("stops at the cap of 10: the rest are 'roster full'", () => {
    const many = Array.from({ length: 12 }, (_, i) => prof(`m${i}`, "Pat", `Player${String.fromCharCode(65 + i)}`));
    const teams = [team("t1", "Alphas", { players: 7, cap: 10, members: Array.from({ length: 7 }, (_, i) => ({ user_id: `x${i}`, name: "X", is_captain: i === 0, status: (i === 0 ? "captain" : "accepted") as "captain" | "accepted" })) })];
    const r = run(["Alphas", ...many.slice(0, 5).map((p) => `Pat ${p.last_name}`)].join("\n"), teams, many);
    expect(r.rows.map((x) => x.status)).toEqual(["will_add", "will_add", "will_add", "roster_full", "roster_full"]);
    expect(r.will_add).toBe(3);
  });
  it("a closed team refuses every line; two teams with one name refuse too", () => {
    const closed = [team("t1", "Alphas", { closed: true })];
    expect(run("Alphas\nAnn One", closed, people).rows[0]!.status).toBe("team_closed");
    const dup = [team("t1", "Alphas"), team("t2", "Alphas")];
    expect(run("Alphas\nAnn One", dup, people).rows[0]!.status).toBe("team_ambiguous");
  });
  it("the button says how many", () => {
    expect(addButtonLabel(1)).toBe("Add the 1 person marked will be added");
    expect(addButtonLabel(38)).toBe("Add the 38 people marked will be added");
  });
});

describe("saving, on the in-memory database", () => {
  const world = () =>
    makeDb({
      profiles: [
        { id: "admin", is_admin: true, first_name: "Ada", last_name: "Min", username: "ada" },
        { id: "plain", is_admin: false, first_name: "Pat", last_name: "Plain", username: "pat" },
        { id: "cap", first_name: "Cora", last_name: "Captain", username: "cora" },
        { id: "p1", first_name: "Samuel", last_name: "Rivera", username: "sr" },
        { id: "p2", first_name: "Alex", last_name: "Jönes", username: "aj" },
        { id: "p3", first_name: "Alex", last_name: "Jones", username: "aj2" },
      ],
      tournaments: [{ id: "t1", max_teams: 8, canceled_at: null, slug: "cup" }],
      tournament_captains: [{ id: "c1", tournament_id: "t1", user_id: "cap", status: "claim_submitted", captain_verified: true, team_name: "Alphas", expected_players: 5 }],
      tournament_roster: [],
      admin_audit_log: [],
      chat_rooms: [],
      chat_room_members: [],
    });
  const client = (db: ReturnType<typeof world>) => fakeClient(db as never) as never;
  const text = "Alphas\nSam Rivera\nAlex Jones\nNobody Here\nCora Captain";

  it("a non-admin is refused and nothing is written", async () => {
    const db = world();
    expect(await previewPasteRoster(client(db), { actorId: "plain", tournamentId: "t1", text })).toMatchObject({ ok: false, status: 403 });
    expect(await applyPasteRoster(client(db), { actorId: "plain", tournamentId: "t1", text })).toMatchObject({ ok: false, status: 403 });
    expect(await applyPasteRoster(client(db), { actorId: "", tournamentId: "t1", text })).toMatchObject({ ok: false, status: 403 });
    expect(db.tables.tournament_roster).toEqual([]);
    expect(db.tables.admin_audit_log).toEqual([]);
  });
  it("preview writes nothing", async () => {
    const db = world();
    const r = await previewPasteRoster(client(db), { actorId: "admin", tournamentId: "t1", text });
    expect(r).toMatchObject({ ok: true });
    expect(db.tables.tournament_roster).toEqual([]);
    expect(db.tables.admin_audit_log).toEqual([]);
  });
  it("adds only the 'will be added' people with one audit line each plus one for the bulk action, and is safe to repeat", async () => {
    const db = world();
    const r = await applyPasteRoster(client(db), { actorId: "admin", tournamentId: "t1", text, picks: { "3": "p3" } });
    expect(r).toMatchObject({ ok: true, data: { added: 2, failed: 0 } });
    expect(db.tables.tournament_roster).toMatchObject([{ user_id: "p1", status: "accepted" }, { user_id: "p3", status: "accepted" }]);
    const actions = db.tables.admin_audit_log!.map((a) => a.action);
    expect(actions.filter((a) => a === "admin_add_roster_player")).toHaveLength(2);
    expect(actions.filter((a) => a === "admin_paste_roster")).toHaveLength(1);
    expect(db.tables.admin_audit_log!.find((a) => a.action === "admin_paste_roster")!.detail).toMatchObject({ added: 2, notified: false });
    const again = await applyPasteRoster(client(db), { actorId: "admin", tournamentId: "t1", text, picks: { "3": "p3" } });
    expect(again).toMatchObject({ ok: true, data: { added: 0, failed: 0 } });
    expect(db.tables.tournament_roster).toHaveLength(2);
    expect(db.tables.admin_audit_log!.filter((a) => a.action === "admin_paste_roster")).toHaveLength(1);
  });
  it("two accounts that normalize to the same name (Jönes and Jones) are not added without a pick", async () => {
    const db = world();
    const r = await applyPasteRoster(client(db), { actorId: "admin", tournamentId: "t1", text: "Alphas\nAlex Jones" });
    expect(r).toMatchObject({ ok: true, data: { added: 0 } });
    expect(db.tables.tournament_roster).toEqual([]);
  });
  it("a failing row never hides the others and is not shown as added", async () => {
    const db = world();
    const c = client(db) as unknown as { from: (t: string) => unknown };
    const real = c.from.bind(c);
    let n = 0;
    (c as { from: unknown }).from = (t: string) => {
      const q = real(t) as { insert: (v: unknown) => unknown };
      if (t === "tournament_roster") {
        const ins = q.insert.bind(q);
        q.insert = (v: unknown) => (++n === 1 ? { select: () => ({ single: async () => ({ data: null, error: { message: "boom" } }) }) } : ins(v));
      }
      return q;
    };
    const r = await applyPasteRoster(c as never, { actorId: "admin", tournamentId: "t1", text: "Alphas\nSam Rivera\nAlex Jones", picks: { "3": "p3" } });
    expect(r).toMatchObject({ ok: true, data: { added: 1, failed: 1 } });
    if (r.ok) expect(r.data.results.map((x) => x.outcome)).toEqual(["failed", "added"]);
    expect(db.tables.tournament_roster).toHaveLength(1);
  });
});
