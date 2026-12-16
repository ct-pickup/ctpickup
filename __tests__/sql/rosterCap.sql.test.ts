import { afterEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec } from "./pgClient";

const h = vi.hoisted(() => ({ user: "", pushes: [] as { ids: string[]; msg: Record<string, unknown> }[] }));

// Only the parts that need tables the scratch database does not have are replaced: the push, the team chat room, the player lookup by
// name or email, and the drive time check. Every tournament table is the real, production shaped one.
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[], msg: Record<string, unknown>) => {
    h.pushes.push({ ids: [...ids], msg });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ addUserToTournamentTeamRoom: async () => undefined, ensureTournamentTeamRoom: async () => null }));
vi.mock("@/lib/pickup/lookupPlayerByIdentifier", () => ({
  lookupPickupPlayerByUsernameOrEmail: async (_a: unknown, identifier: string) => {
    const hit = psqlExec(`select id from public.profiles where lower(username) = '${identifier.toLowerCase().replace(/'/g, "''")}'`).out;
    return hit ? { user_id: hit, full_name: null, username: identifier } : null;
  },
}));
// The travel range check (lib/tournament/travelRange.ts) asks the map service for drive times; here it never answers, so the region rule decides
// and a tournament with no venue lets everyone through. Its own rules are tested in __tests__/tournament/inviteDriveRange.test.ts.
vi.mock("@/lib/venueDistance", async () => {
  const actual = await vi.importActual<typeof import("@/lib/venueDistance")>("@/lib/venueDistance");
  return { ...actual, googleDriveMinutesFromZipsToDestination: async () => new Map<string, number>() };
});
vi.mock("@/lib/server/runtimeClients", async () => {
  const { pgClient: client } = await import("./pgClient");
  return {
    getSupabaseAdmin: () => client(),
    getSupabaseAnon: () => ({ auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) } }),
  };
});

import { GET, POST } from "../../app/api/tournament/roster/route";
import { resetJoinRequestPersonColumnForTests } from "../../lib/tournament/joinRequestPerson";

/**
 * The roster cap is 10 (captain plus nine) for every team, whatever number the team typed in its claim form, through the real roster route
 * and the production shaped scratch tables. Invited players count toward the cap just like accepted ones.
 */
const T = uuid(4500);
const CAP = uuid(4501);
const CAPTAIN = uuid(4502);
const NEW1 = uuid(4503);
const NEW2 = uuid(4504);
const FILL = (i: number) => uuid(4510 + i);

const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rosterCount = () => Number(one(`select count(*) from public.tournament_roster where captain_id = '${CAP}'`));

function seed(expected: number) {
  cleanup();
  q("alter table public.profiles add column if not exists zip_code text, add column if not exists nearest_venue text, add column if not exists max_drive_minutes int, add column if not exists playing_position text");
  q("alter table public.tournaments add column if not exists venue text");
  q("alter table public.tournament_captains add column if not exists expected_players int");
  const ids = [CAPTAIN, NEW1, NEW2, ...Array.from({ length: 10 }, (_, i) => FILL(i))];
  q(`insert into auth.users (id) values ${ids.map((i) => `('${i}')`).join(",")} on conflict do nothing`);
  q(`insert into public.profiles (id, approved, first_name, last_name, username) values ('${CAPTAIN}', true, 'Cass', 'Captain', 'cass'), ('${NEW1}', true, 'Nia', 'One', 'nia1'), ('${NEW2}', true, 'Omar', 'Two', 'omar2') ${Array.from({ length: 10 }, (_, i) => `, ('${FILL(i)}', true, 'Fill', 'P${i}', 'fill${i}')`).join("")} on conflict (id) do nothing`);
  q(`insert into public.tournaments (id, title, slug, is_active, venue, service_region) values ('${T}', 'Cap', 'cap-cup', true, 'Park', 'CT')`);
  const ins = q(`insert into public.tournament_captains (id, tournament_id, user_id, team_name, captain_name, status, expected_players) values ('${CAP}', '${T}', '${CAPTAIN}', 'Reds', 'Cass Captain', 'payment_received', ${expected})`);
  if (!ins.ok) throw new Error(ins.err);
  resetJoinRequestPersonColumnForTests();
}
function cleanup() {
  q(`delete from public.tournament_join_requests where tournament_id = '${T}'`);
  q(`delete from public.tournament_roster where tournament_id = '${T}' or captain_id = '${CAP}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  const ids = [CAPTAIN, NEW1, NEW2, ...Array.from({ length: 10 }, (_, i) => FILL(i))];
  q(`delete from public.profiles where id in (${ids.map((i) => `'${i}'`).join(",")})`);
  q(`delete from auth.users where id in (${ids.map((i) => `'${i}'`).join(",")})`);
}
/** n players already on the team: the first `accepted` are accepted, the rest are pending invites. */
function fill(n: number, accepted = n) {
  for (let i = 0; i < n; i++) q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${FILL(i)}', '${i < accepted ? "accepted" : "invited"}')`);
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
const bearer = { authorization: "Bearer t" };
async function post(user: string, body: Record<string, unknown>) {
  h.user = user;
  const res = await POST(new Request("https://site.test/api/tournament/roster", { method: "POST", headers: bearer, body: JSON.stringify(body) }));
  return { status: res.status, json: (await res.json()) as Json };
}
async function get(user: string, qs: string) {
  h.user = user;
  const res = await GET(new Request(`https://site.test/api/tournament/roster?${qs}`, { headers: bearer }));
  return { status: res.status, json: (await res.json()) as Json };
}
const invite = (identifier: string) => post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier });

describe.skipIf(!SQL_TESTS_ENABLED)("roster cap of 10 (real route, real Postgres)", () => {
  afterEach(cleanup);

  it("a team that typed 6 and already has 6 players (captain plus 5) can now take more, up to 10 in all", async () => {
    seed(6);
    fill(5);
    expect((await invite("nia1")).status).toBe(200);
    expect((await invite("omar2")).status).toBe(200);
    expect(rosterCount()).toBe(7);
  });

  it("the 11th player is refused with a plain sentence on invite, request to join and approve", async () => {
    seed(6);
    fill(9);
    const inv = await invite("nia1");
    expect(inv.status).toBe(409);
    expect(inv.json.code).toBe("roster_full");
    expect(inv.json.error).toBe("This team's roster is full.");
    expect(inv.json.error).not.toMatch(/roster_full/);
    const rj = await post(NEW2, { action: "request_join", captain_id: CAP, tournament_id: T });
    expect(rj.status).toBe(409);
    expect(rj.json.code).toBe("roster_full");
    expect(rosterCount()).toBe(9);
  });

  it("approving a join request is refused once the team is at 10, and works at 9", async () => {
    seed(6);
    fill(7);
    const req = (await post(NEW1, { action: "request_join", captain_id: CAP, tournament_id: T })).json.request;
    const req2 = (await post(NEW2, { action: "request_join", captain_id: CAP, tournament_id: T })).json.request;
    q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${FILL(7)}', 'accepted')`); // 8 others
    expect((await post(CAPTAIN, { action: "respond_request", request_id: req.id, approve: true })).status).toBe(200); // 9th other: captain + 9 = 10
    const full = await post(CAPTAIN, { action: "respond_request", request_id: req2.id, approve: true });
    expect(full.status).toBe(409);
    expect(full.json.code).toBe("roster_full");
    expect(rosterCount()).toBe(9);
  });

  it("pending invites count toward the cap, so a captain cannot over invite", async () => {
    seed(6);
    fill(9, 4); // 4 accepted + 5 invited
    expect((await invite("nia1")).json.code).toBe("roster_full");
    q(`update public.tournament_roster set status = 'declined' where user_id = '${FILL(8)}'`); // a declined invite frees a slot
    expect((await invite("nia1")).status).toBe(200);
  });

  it("the player lists show the cap as 10 and the spots left, for a team that typed 6", async () => {
    seed(6);
    fill(5, 3); // 3 accepted + 2 invited
    const cat = await get(NEW1, `join_catalog=1&tournament_id=${T}`);
    expect(cat.status).toBe(200);
    expect(cat.json.teams[0]).toMatchObject({ captain_id: CAP, expected_players: 10, spots_remaining: 4 });
    const mine = await get(CAPTAIN, `captain_id=${CAP}`);
    expect(mine.json.captain.expected_players).toBe(10);
    expect(mine.json.captain).toMatchObject({ id: CAP, team_name: "Reds", status: "payment_received" }); // the rest of the shape the app reads is unchanged
  });

  it("a team that chose a bigger roster keeps it (12 means 11 others)", async () => {
    seed(12);
    fill(9);
    expect((await invite("nia1")).status).toBe(200);
    expect((await get(NEW2, `join_catalog=1&tournament_id=${T}`)).json.teams[0]).toMatchObject({ expected_players: 12, spots_remaining: 1 });
    expect((await invite("omar2")).status).toBe(200);
    expect((await invite("fill9")).json.code).toBe("roster_full");
  });

  it("the entry fee is untouched: a team that typed 6 is still charged for 6", async () => {
    seed(6);
    const { captainEntryCents } = await import("../../shared/tournamentPrice");
    expect(captainEntryCents(Number(one(`select expected_players from public.tournament_captains where id = '${CAP}'`)))).toBe(6 * 5000);
  });
});
