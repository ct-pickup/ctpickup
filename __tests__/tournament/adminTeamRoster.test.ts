import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { makeDb, fakeClient } from "../helpers/fakeSupabase";
import { addPlayerToTeam, addTeamForCaptain, playerSearchTokens, removePlayerFromTeam } from "@/lib/tournament/adminTeamRoster";
import { addPlayerSuccess, addTeamSuccess, describeReply, removeConfirmText, removeSuccess } from "@/lib/tournament/teamToolsMessages";

const world = () =>
  makeDb({
    profiles: [
      { id: "admin", is_admin: true, first_name: "Ada", last_name: "Min" },
      { id: "cap", first_name: "Cora", last_name: "Captain" },
      { id: "p1", first_name: "Sam", last_name: "Rivera" },
      { id: "p2", first_name: "Alex", last_name: "Jones" },
      { id: "plain", is_admin: false, first_name: "Pat", last_name: "Player" },
    ],
    tournaments: [{ id: "t1", max_teams: 8, canceled_at: null, slug: "cup" }],
    tournament_captains: [{ id: "c1", tournament_id: "t1", user_id: "cap", status: "claim_submitted", captain_verified: true, team_name: "Alphas", expected_players: 5 }],
    tournament_roster: [],
    admin_audit_log: [],
    chat_rooms: [],
    chat_room_members: [],
  });
const client = (db: ReturnType<typeof world>) => fakeClient(db as never) as never;

describe("who may use the team tools", () => {
  it("a non-admin is refused by every library function and nothing is written", async () => {
    const db = world();
    const c = client(db);
    expect(await addTeamForCaptain(c, { actorId: "plain", tournamentId: "t1", userId: "p1", teamName: "Zed", captainName: "Sam Rivera" })).toMatchObject({ ok: false, status: 403 });
    expect(await addPlayerToTeam(c, { actorId: "plain", captainId: "c1", userId: "p1" })).toMatchObject({ ok: false, status: 403 });
    expect(await removePlayerFromTeam(c, { actorId: "plain", captainId: "c1", userId: "p1" })).toMatchObject({ ok: false, status: 403 });
    expect(await addPlayerToTeam(c, { actorId: "", captainId: "c1", userId: "p1" })).toMatchObject({ ok: false, status: 403 });
    expect(db.tables.tournament_roster).toEqual([]);
    expect(db.tables.tournament_captains).toHaveLength(1);
    expect(db.tables.admin_audit_log).toEqual([]);
  });
});

describe("the rules, on the in-memory database", () => {
  it("adds a player as accepted, writes one audit line with travel_range skipped, and sends nothing", async () => {
    const db = world();
    const r = await addPlayerToTeam(client(db), { actorId: "admin", captainId: "c1", userId: "p1" });
    expect(r).toMatchObject({ ok: true, data: { flipped: false, players: 2 } });
    expect(db.tables.tournament_roster).toMatchObject([{ captain_id: "c1", user_id: "p1", status: "accepted" }]);
    expect(db.tables.admin_audit_log).toMatchObject([{ actor_id: "admin", action: "admin_add_roster_player", detail: { travel_range: "skipped", notified: false } }]);
  });
  it("refuses the 11th person with a plain sentence and flips an invited row without adding one", async () => {
    const db = world();
    for (let i = 0; i < 9; i++) db.tables.tournament_roster!.push({ id: `r${i}`, captain_id: "c1", tournament_id: "t1", user_id: `x${i}`, status: i === 0 ? "invited" : "accepted" });
    db.tables.profiles!.push({ id: "x0", first_name: "Xa", last_name: "Zed" });
    const over = await addPlayerToTeam(client(db), { actorId: "admin", captainId: "c1", userId: "p1" });
    expect(over).toMatchObject({ ok: false, status: 409, error: "Alphas already has 10 players, which is the limit. Remove someone first." });
    const flip = await addPlayerToTeam(client(db), { actorId: "admin", captainId: "c1", userId: "x0" });
    expect(flip).toMatchObject({ ok: true, data: { flipped: true } });
    expect(db.tables.tournament_roster).toHaveLength(9);
  });
  it("refuses a player who is on another team, naming it", async () => {
    const db = world();
    db.tables.tournament_captains!.push({ id: "c2", tournament_id: "t1", user_id: "p2", status: "payment_received", team_name: "Betas", expected_players: 5 });
    db.tables.tournament_roster!.push({ id: "r1", captain_id: "c2", tournament_id: "t1", user_id: "p1", status: "accepted" });
    const r = await addPlayerToTeam(client(db), { actorId: "admin", captainId: "c1", userId: "p1" });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect((r as { error: string }).error).toMatch(/Sam Rivera is already on the team Betas in this tournament/);
    expect(db.tables.tournament_roster).toHaveLength(1);
  });
  it("never removes the captain, and a missing player is a plain 404", async () => {
    const db = world();
    expect(await removePlayerFromTeam(client(db), { actorId: "admin", captainId: "c1", userId: "cap" })).toMatchObject({ ok: false, status: 409 });
    expect(await removePlayerFromTeam(client(db), { actorId: "admin", captainId: "c1", userId: "p1" })).toMatchObject({ ok: false, status: 404 });
    expect(db.tables.admin_audit_log).toEqual([]);
  });
  it("a team for a captain is approved and never paid; a second team for the same captain is refused", async () => {
    const db = world();
    const ok = await addTeamForCaptain(client(db), { actorId: "admin", tournamentId: "t1", userId: "p1", teamName: "Gammas", captainName: "Sam Rivera" });
    expect(ok.ok).toBe(true);
    const row = db.tables.tournament_captains!.find((c) => c.team_name === "Gammas")!;
    expect(row).toMatchObject({ status: "claim_submitted", captain_verified: true, expected_players: 5 });
    expect(row.payment_method).toBeUndefined();
    expect(row.payment_received_at).toBeUndefined();
    const dup = await addTeamForCaptain(client(db), { actorId: "admin", tournamentId: "t1", userId: "p1", teamName: "Deltas", captainName: "Sam Rivera" });
    expect(dup).toMatchObject({ ok: false, status: 409 });
  });
  it("refuses a team when every place is taken by paid teams", async () => {
    const db = world();
    db.tables.tournaments![0]!.max_teams = 1;
    db.tables.tournament_captains![0]!.status = "payment_received";
    const r = await addTeamForCaptain(client(db), { actorId: "admin", tournamentId: "t1", userId: "p1", teamName: "Late", captainName: "Sam Rivera" });
    expect(r).toMatchObject({ ok: false, status: 409, error: "All 1 team places are taken. Raise the maximum number of teams in the tournament settings first." });
  });
  it("if the history line fails, the change is undone", async () => {
    const db = world();
    db.mintIds = ["tournament_roster", "tournament_captains"];
    db.failTables.admin_audit_log = "down";
    const r = await addPlayerToTeam(client(db), { actorId: "admin", captainId: "c1", userId: "p1" });
    expect(r).toMatchObject({ ok: false, status: 500 });
    expect(db.tables.tournament_roster).toEqual([]);
    const t = await addTeamForCaptain(client(db), { actorId: "admin", tournamentId: "t1", userId: "p2", teamName: "Nope", captainName: "Alex Jones" });
    expect(t.ok).toBe(false);
    expect(db.tables.tournament_captains).toHaveLength(1);
  });
});

describe("search words", () => {
  it("keeps letters, numbers and . _ ' - only, at most 4 words", () => {
    expect(playerSearchTokens("Sam, Rivera);drop")).toEqual(["sam", "rivera", "drop"]);
    expect(playerSearchTokens("a b c d e f")).toHaveLength(4);
    expect(playerSearchTokens("   ")).toEqual([]);
    expect(playerSearchTokens("O'Neil-Smith")).toEqual(["o'neil-smith"]);
  });
});

describe("the words the panel shows", () => {
  it("success only for HTTP 200 with ok:true", () => {
    expect(describeReply({ status: 200, json: { ok: true } }, "Good").ok).toBe(true);
    expect(describeReply({ status: 200, json: {} }, "Good").ok).toBe(false);
    expect(describeReply({ status: 200, json: null }, "Good").ok).toBe(false);
    expect(describeReply({ status: 500, json: { ok: true } }, "Good").ok).toBe(false);
  });
  it("failures are plain sentences, never raw codes", () => {
    expect(describeReply({ status: 0, json: null }, "x").message).toMatch(/No connection\. Nothing was changed/);
    expect(describeReply({ status: 401, json: { error: "Unauthorized" } }, "x").message).toMatch(/signed out/);
    expect(describeReply({ status: 403, json: { error: "Forbidden" } }, "x").message).toMatch(/not allowed/);
    expect(describeReply({ status: 409, json: { error: "Sam R. is already on Alphas." } }, "x").message).toBe("Sam R. is already on Alphas.");
    expect(describeReply({ status: 500, json: { error: "roster_full" } }, "x").message).toBe("That did not work and nothing was changed. Try again.");
    expect(describeReply({ status: 500, json: null }, "x").message).toMatch(/nothing was changed/);
  });
  it("the confirmation and success texts say what happened and that nobody was told", () => {
    expect(removeConfirmText("Sam R.", "Alphas")).toBe("Remove Sam R. from Alphas? They are taken off the roster right away and are not told. You can add them again later.");
    expect(addPlayerSuccess("Sam R.", "Alphas")).toMatch(/not notified/);
    expect(addTeamSuccess("Gammas")).toMatch(/not marked paid.*not notified/);
    expect(removeSuccess("Sam R.", "Alphas")).toBe("Sam R. was removed from Alphas.");
  });
});

describe("the panel", () => {
  const src = readFileSync(new URL("../../app/admin/tournament/TeamTools.tsx", import.meta.url), "utf8");
  it("asks before removing, has no remove button for the captain, and shows success only through describeReply", () => {
    expect(src).toMatch(/role="alertdialog"/);
    expect(src).toMatch(/m\.is_captain \? null/);
    expect(src).toMatch(/describeReply\(r, success\)/);
    expect(src).toMatch(/if \(out\.ok\) \{/);
  });
  it("is on /admin/tournament and linked from Teams and groups", () => {
    const page = readFileSync(new URL("../../app/admin/tournament/page.tsx", import.meta.url), "utf8");
    expect(page).toMatch(/<TeamTools /);
    expect(page).toMatch(/href="#team-tools"/);
  });
});
