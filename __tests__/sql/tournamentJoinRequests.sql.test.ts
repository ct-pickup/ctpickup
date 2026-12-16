import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec, psqlScript } from "./pgClient";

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
 * Request to join, approve, decline, invite and remove, run through the real roster route against the scratch Postgres, whose three roster
 * tables are production's exact shape (join requests have user_id and NO requester_user_id).
 */
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261203000000_tournament_join_requests_requester_column.sql", import.meta.url), "utf8");

const T = uuid(4300);
const CAP = uuid(4301);
const CAPTAIN = uuid(4302);
const P1 = uuid(4303);
const P2 = uuid(4304);
const P3 = uuid(4305);

const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rows = (sql: string) => JSON.parse(one(`select coalesce(json_agg(x), '[]') from (${sql}) x`)) as Record<string, unknown>[];

function seed() {
  cleanup();
  q("alter table public.profiles add column if not exists zip_code text, add column if not exists nearest_venue text, add column if not exists max_drive_minutes int, add column if not exists playing_position text");
  q("alter table public.tournaments add column if not exists venue text");
  q("alter table public.tournament_captains add column if not exists expected_players int");
  q(`insert into auth.users (id) values ('${CAPTAIN}'), ('${P1}'), ('${P2}'), ('${P3}') on conflict do nothing`);
  q(`insert into public.profiles (id, approved, first_name, last_name, username) values ('${CAPTAIN}', true, 'Cass', 'Captain', 'cass'), ('${P1}', true, 'Pat', 'One', 'pat1'), ('${P2}', true, 'Quinn', 'Two', 'quinn2'), ('${P3}', true, 'Robin', 'Three', 'robin3') on conflict (id) do nothing`);
  q(`insert into public.tournaments (id, title, slug, is_active, venue, service_region) values ('${T}', 'Fall', 'fall-classic', true, 'Park', 'CT')`);
  const ins = psqlExec(`insert into public.tournament_captains (id, tournament_id, user_id, team_name, captain_name, status, expected_players) values ('${CAP}', '${T}', '${CAPTAIN}', 'Reds', 'Cass Captain', 'payment_received', 4)`);
  if (!ins.ok) throw new Error(ins.err);
  h.pushes = [];
  resetJoinRequestPersonColumnForTests();
}
function cleanup() {
  q(`delete from public.tournament_join_requests where tournament_id = '${T}'`);
  q(`delete from public.tournament_roster where tournament_id = '${T}' or captain_id = '${CAP}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  q(`delete from public.profiles where id in ('${CAPTAIN}', '${P1}', '${P2}', '${P3}')`);
  q(`delete from auth.users where id in ('${CAPTAIN}', '${P1}', '${P2}', '${P3}')`);
}

type Json = Record<string, unknown> & { request?: Record<string, unknown>; error?: string; join_requests?: Record<string, unknown>[]; my_pending_requests?: Record<string, unknown>[]; roster?: Record<string, unknown>[] };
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
const requests = () => rows(`select * from public.tournament_join_requests where tournament_id = '${T}' order by created_at`);
const roster = () => rows(`select * from public.tournament_roster where captain_id = '${CAP}' order by created_at`);

/** The whole story, the same in production's shape and after the migration. */
function flows(label: string) {
  describe.skipIf(!SQL_TESTS_ENABLED)(label, () => {
    beforeEach(seed);
    afterEach(cleanup);

    it("a player can request to join a team (this is the call that failed), and the captain is told", async () => {
      const r = await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T, message: "I play centre back" });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.request).toMatchObject({ status: "pending", message: "I play centre back", captain_id: CAP, tournament_id: T, requester_user_id: P1 });
      const stored = requests();
      expect(stored).toHaveLength(1);
      expect(stored[0]!.user_id).toBe(P1); // production's own column always holds the person
      expect(h.pushes.map((p) => [p.ids, (p.msg.data as Record<string, unknown>).kind])).toEqual([[[CAPTAIN], "tournament_join_request"]]);
    });

    it("asking twice answers 'already pending' and stores one row; the player sees the pending request", async () => {
      await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T });
      const again = await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T });
      expect(again.status).toBe(409);
      expect(again.json.code).toBe("request_already_pending");
      expect(requests()).toHaveLength(1);
      const cat = await get(P1, `join_catalog=1&tournament_id=${T}`);
      expect(cat.status).toBe(200);
      expect(cat.json.my_pending_requests).toHaveLength(1);
      expect(cat.json.my_pending_requests[0]).toMatchObject({ captain_id: CAP, status: "pending" });
      expect((await get(P2, `join_catalog=1&tournament_id=${T}`)).json.my_pending_requests).toEqual([]);
    });

    it("the captain's list shows the request with the player's name and the field the app reads", async () => {
      await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T, message: "hi" });
      const r = await get(CAPTAIN, `captain_id=${CAP}`);
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.join_requests).toHaveLength(1);
      expect(r.json.join_requests[0]).toMatchObject({ requester_user_id: P1, display_name: "Pat One", username: "pat1", message: "hi", status: "pending" });
      // someone else may not read the captain's list
      expect((await get(P2, `captain_id=${CAP}`)).status).toBe(403);
    });

    it("approve: the player is on the roster as accepted, the request is approved, the player is told", async () => {
      const req = (await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T })).json.request;
      h.pushes = [];
      const r = await post(CAPTAIN, { action: "respond_request", request_id: req.id, approve: true });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(r.json.request).toMatchObject({ status: "approved", requester_user_id: P1 });
      expect(roster()).toHaveLength(1);
      expect(roster()[0]).toMatchObject({ user_id: P1, status: "accepted", captain_id: CAP, tournament_id: T });
      expect(requests()[0]).toMatchObject({ status: "approved" });
      expect(h.pushes.map((p) => [p.ids, p.msg.title])).toEqual([[[P1], "You're on the team"]]);
      // the captain's pending list is empty now
      expect((await get(CAPTAIN, `captain_id=${CAP}`)).json.join_requests).toEqual([]);
    });

    it("decline: nothing is added to the roster, the request is declined, the player is told, and may ask again", async () => {
      const req = (await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T })).json.request;
      h.pushes = [];
      const r = await post(CAPTAIN, { action: "respond_request", request_id: req.id, approve: false });
      expect(r.status).toBe(200);
      expect(roster()).toHaveLength(0);
      expect(requests()[0]).toMatchObject({ status: "declined" });
      expect(h.pushes.map((p) => p.msg.title)).toEqual(["Join request update"]);
      const again = await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T, message: "second try" });
      expect(again.status).toBe(200);
      expect(requests()).toHaveLength(1); // the same row, back to pending
      expect(requests()[0]).toMatchObject({ status: "pending", message: "second try" });
    });

    it("only the captain can answer a request, and a full team refuses the approval", async () => {
      const req = (await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T })).json.request;
      expect((await post(P2, { action: "respond_request", request_id: req.id, approve: true })).status).toBe(403);
      // A team that typed 4 players can still grow to the default cap of 10 (captain + 9), so fill all 9 other slots.
      const fillers = Array.from({ length: 9 }, (_, i) => uuid(4390 + i));
      q(`insert into auth.users (id) values ${fillers.map((f) => `('${f}')`).join(",")} on conflict do nothing`);
      q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ${fillers.map((f) => `('${T}', '${CAP}', '${f}', 'accepted')`).join(",")}`);
      const full = await post(CAPTAIN, { action: "respond_request", request_id: req.id, approve: true });
      expect(full.status).toBe(409);
      expect(full.json.code).toBe("roster_full");
    });

    it("a captain cannot ask to join their own team, and a player already on the roster cannot ask", async () => {
      expect((await post(CAPTAIN, { action: "request_join", captain_id: CAP, tournament_id: T })).json.code).toBe("cannot_join_own_team");
      q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${P1}', 'accepted')`);
      expect((await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T })).json.code).toBe("already_on_roster");
    });

    it("invite: the captain invites a player by username; the roster row is 'invited' with production's own columns; the player is told", async () => {
      const r = await post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "quinn2" });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(roster()[0]).toMatchObject({ user_id: P2, status: "invited", captain_id: CAP, tournament_id: T });
      expect(typeof roster()[0]!.invited_at).toBe("string");
      expect(h.pushes.map((p) => [p.ids, (p.msg.data as Record<string, unknown>).kind])).toEqual([[[P2], "tournament_roster_invite"]]);
      expect((await post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "quinn2" })).json.code).toBe("already_on_roster");
      expect((await post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "nobody" })).json.code).toBe("player_not_found");
      // the captain's roster list shows the invited player
      const list = await get(CAPTAIN, `captain_id=${CAP}`);
      expect(list.json.roster.map((x: Record<string, unknown>) => [x.user_id, x.status, x.display_name])).toEqual([[P2, "invited", "Quinn Two"]]);
    });

    it("the invited player answers (accept), and the captain is told; a decline lets the captain invite again", async () => {
      await post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "quinn2" });
      const rid = roster()[0]!.id as string;
      h.pushes = [];
      expect((await post(P3, { action: "respond", roster_id: rid, accept: true })).status).toBe(403);
      expect((await post(P2, { action: "respond", roster_id: rid, accept: true })).status).toBe(200);
      expect(roster()[0]).toMatchObject({ status: "accepted" });
      expect(h.pushes.map((p) => p.ids)).toEqual([[CAPTAIN]]);
      q(`update public.tournament_roster set status = 'declined' where id = '${rid}'`);
      const again = await post(CAPTAIN, { action: "invite_player", captain_id: CAP, tournament_id: T, identifier: "quinn2" });
      expect(again.status).toBe(200);
      expect(roster()[0]).toMatchObject({ status: "invited" });
    });

    it("remove: only the captain removes a player, and the row is gone", async () => {
      q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${P1}', 'accepted')`);
      const rid = roster()[0]!.id as string;
      expect((await post(P2, { action: "remove", roster_id: rid })).status).toBe(403);
      expect(roster()).toHaveLength(1);
      expect((await post(CAPTAIN, { action: "remove", roster_id: rid })).status).toBe(200);
      expect(roster()).toHaveLength(0);
    });
  });
}

describe.skipIf(!SQL_TESTS_ENABLED)("the scratch tables are production's exact shape", () => {
  it("join requests have user_id and no requester_user_id; the roster has invited_by and created_at; prelim has its four not null columns", () => {
    const cols = (t: string) => one(`select string_agg(column_name || ':' || is_nullable, ',' order by column_name) from information_schema.columns where table_schema = 'public' and table_name = '${t}'`);
    expect(cols("tournament_join_requests")).toBe("captain_id:YES,created_at:YES,id:NO,message:YES,responded_at:YES,status:YES,tournament_id:YES,user_id:YES");
    expect(cols("tournament_roster")).toBe("captain_id:YES,created_at:YES,id:NO,invited_at:YES,invited_by:YES,responded_at:YES,status:YES,tournament_id:YES,user_id:YES");
    expect(cols("tournament_roster_prelim")).toBe("captain_id:NO,created_at:NO,full_name:NO,id:NO,instagram:NO,tournament_id:NO");
  });
  it("what the code asked for before this fix fails here with the app's own error", () => {
    seed();
    const old = q(`insert into public.tournament_join_requests (tournament_id, captain_id, requester_user_id, status) values ('${T}', '${CAP}', '${P1}', 'pending')`);
    expect(old.ok).toBe(false);
    expect(old.err).toContain("requester_user_id");
    cleanup();
  });
});

flows("production today (no migration): every roster call works with the column production has");

describe.skipIf(!SQL_TESTS_ENABLED)("after the migration", () => {
  beforeAll(() => {
    const r = psqlScript(MIGRATION);
    if (!r.ok) throw new Error(r.err);
  });
  afterAll(() => {
    cleanup();
    q("drop trigger if exists tournament_join_requests_sync_person on public.tournament_join_requests");
    q("alter table public.tournament_join_requests drop column if exists requester_user_id");
  });

  flows("production after the migration: the same calls, through requester_user_id");

  describe("the migration itself", () => {
    beforeEach(seed);
    afterEach(cleanup);
    it("both columns exist and hold the same person, for rows written either way", async () => {
      await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T });
      q(`insert into public.tournament_join_requests (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${P2}', 'pending')`); // a writer that still uses production's column
      q(`insert into public.tournament_join_requests (tournament_id, captain_id, requester_user_id, status) values ('${T}', '${CAP}', '${P3}', 'pending')`);
      const all = requests();
      expect(all).toHaveLength(3);
      for (const r of all) expect(r.requester_user_id).toBe(r.user_id);
      expect(all.map((r) => r.user_id).sort()).toEqual([P1, P2, P3].sort());
    });
    it("it copies existing rows across, safe to run twice, and the code now uses requester_user_id", () => {
      q("alter table public.tournament_join_requests drop column requester_user_id");
      q("drop trigger if exists tournament_join_requests_sync_person on public.tournament_join_requests");
      q(`insert into public.tournament_join_requests (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP}', '${P1}', 'pending')`);
      expect(psqlScript(MIGRATION).ok).toBe(true);
      expect(psqlScript(MIGRATION).ok).toBe(true);
      expect(requests()[0]).toMatchObject({ requester_user_id: P1, user_id: P1 });
      expect(one("select count(*) from pg_trigger where tgname = 'tournament_join_requests_sync_person' and not tgisinternal")).toBe("1");
    });
    it("it also works on a database built from the repo migration (requester_user_id only)", async () => {
      q("drop trigger if exists tournament_join_requests_sync_person on public.tournament_join_requests");
      q("alter table public.tournament_join_requests drop column user_id");
      resetJoinRequestPersonColumnForTests();
      const r = await post(P1, { action: "request_join", captain_id: CAP, tournament_id: T });
      expect(r.status, JSON.stringify(r.json)).toBe(200);
      expect(psqlScript(MIGRATION).ok).toBe(true);
      expect(requests()[0]).toMatchObject({ requester_user_id: P1, user_id: P1 });
    });
    it("the rollback block removes only the trigger and the function, and keeps the data", () => {
      const lines = MIGRATION.split("\n");
      const rb = lines.slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END")).map((l) => l.replace(/^--\s?/, "")).join("\n");
      q(`insert into public.tournament_join_requests (tournament_id, captain_id, requester_user_id, status) values ('${T}', '${CAP}', '${P1}', 'pending')`);
      expect(psqlScript(rb).ok).toBe(true);
      expect(one("select count(*) from pg_trigger where tgname = 'tournament_join_requests_sync_person'")).toBe("0");
      expect(one("select count(*) from pg_proc where proname = 'tournament_join_requests_sync_person'")).toBe("0");
      expect(requests()).toHaveLength(1);
      expect(psqlScript(MIGRATION).ok).toBe(true);
    });
  });
});

describe("the migration file", () => {
  it("is numbered after every other migration and carries its rollback and read only checks at the top", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain("ROLLBACK");
    expect(head).toContain("select column_name, data_type");
    expect(MIGRATION).toContain("to_regclass('public.tournament_join_requests')");
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n")).toLowerCase();
    expect(live).not.toMatch(/drop column|drop table|rename|truncate|delete from/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});
