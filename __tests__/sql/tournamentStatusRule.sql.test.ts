import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { pgClient, psqlExec, psqlScript } from "./pgClient";

const h = vi.hoisted(() => ({ user: "", pushes: [] as { ids: string[]; msg: Record<string, unknown> }[] }));

vi.mock("@sentry/nextjs", () => ({ captureException: () => undefined }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/admin/sync/enqueueRevalidate", () => ({ enqueueRevalidateAndRun: async () => undefined }));
vi.mock("@/lib/admin/surfaceHealth", () => ({ recordTournamentActivationChange: async () => undefined }));
vi.mock("@/lib/admin/requireAdmin", () => ({ requireAdminBearer: async () => ({ ok: true, userId: "00000000-0000-4000-8000-000000004503" }) }));
vi.mock("@/lib/tournament/refundPaidCaptainsOnTournamentCancel", () => ({ refundPaidCaptainsOnTournamentCancel: async () => ({ ok: true }) }));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ ensureTournamentTeamRoom: async () => null, addUserToTournamentTeamRoom: async () => undefined }));
vi.mock("@/lib/waiver/checkWaiverAccepted", () => ({ userHasAcceptedCurrentWaiver: async () => true }));
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[], msg: Record<string, unknown>) => {
    h.pushes.push({ ids: [...ids], msg });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/server/runtimeClients", async () => {
  const { pgClient: client, psqlExec: run } = await import("./pgClient");
  // The one thing the tiny client lacks: upsert (submit-claim uses it). Written here with real SQL, same rules as the table.
  const lit = (v: unknown) => (v === null || v === undefined ? "null" : typeof v === "boolean" ? String(v) : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
  const withUpsert = () => {
    const c = client() as unknown as { from: (t: string) => Record<string, unknown> };
    const from = c.from.bind(c);
    return {
      from: (table: string) => {
        const q = from(table);
        q.upsert = (row: Record<string, unknown>, opts: { onConflict: string }) => {
          const keys = Object.keys(row);
          const conflict = opts.onConflict.split(",").map((s) => `"${s.trim()}"`).join(", ");
          const sql = `with u as (insert into public."${table}" (${keys.map((k) => `"${k}"`).join(", ")}) values (${keys.map((k) => lit(row[k])).join(", ")}) on conflict (${conflict}) do update set ${keys.map((k) => `"${k}" = excluded."${k}"`).join(", ")} returning *) select coalesce(json_agg(u), '[]') from u`;
          return {
            select: () => ({
              single: async () => {
                const r = run(sql);
                if (!r.ok) return { data: null, error: { message: (/ERROR:\s+(.*)/.exec(r.err)?.[1] ?? r.err).trim() } };
                return { data: (JSON.parse(r.out) as unknown[])[0] ?? null, error: null };
              },
            }),
          };
        };
        return q;
      },
    };
  };
  return {
    getSupabaseAdmin: () => withUpsert(),
    getSupabaseAnon: () => ({ auth: { getUser: async () => ({ data: { user: { id: h.user } }, error: null }) } }),
  };
});

import { POST as adminPost } from "../../app/api/admin/tournaments/route";
import { POST as submitClaim } from "../../app/api/tournament/captain/submit-claim/route";

/**
 * Reject, Approve, Undo paid and a new claim, run through the real routes against the scratch Postgres, which carries production's exact
 * status rule on tournament_captains (nine values, no 'claim_rejected'). The scratch database starts as production is today, WITHOUT the fix
 * migration; tests that need the fix apply it and put the old rule back afterwards.
 */
const MIGRATION_FILE = "supabase/migrations/20261204000000_tournament_captains_status_claim_rejected.sql";
const MIGRATION = readFileSync(new URL(`../../${MIGRATION_FILE}`, import.meta.url), "utf8");

const T = uuid(4500);
const CAP = uuid(4501);
const CAPTAIN = uuid(4502);
const ADMIN = uuid(4503);
const OLD_STATUS_RULE =
  "ALTER TABLE public.tournament_captains DROP CONSTRAINT IF EXISTS tournament_captains_status_check; ALTER TABLE public.tournament_captains ADD CONSTRAINT tournament_captains_status_check CHECK (status = ANY (ARRAY['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));";

const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const statusDef = () => one("select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_status_check'");
const row = () => JSON.parse(one(`select coalesce(json_agg(c), '[]') from public.tournament_captains c where id = '${CAP}'`))[0] as Record<string, unknown>;
const audits = () => Number(one(`select count(*) from public.admin_audit_log where detail->>'captain_id' = '${CAP}'`));

function seed(o: { status?: string; verified?: boolean; method?: string | null; mode?: string } = {}) {
  cleanup();
  q("alter table public.tournaments add column if not exists max_teams int, add column if not exists venue text");
  q("create unique index if not exists tournament_captains_probe_user_key on public.tournament_captains (tournament_id, user_id)");
  q(`insert into auth.users (id) values ('${CAPTAIN}') on conflict do nothing`);
  q(`insert into public.profiles (id, approved, first_name, last_name) values ('${CAPTAIN}', true, 'Cass', 'Captain') on conflict (id) do nothing`);
  q(`insert into public.tournaments (id, title, slug, is_active, start_at, service_region, max_teams, payment_mode) values ('${T}', 'Fall', 'fall-classic', true, now() + interval '10 days', 'CT', 12, '${o.mode ?? "manual"}')`);
  const method = o.method ? `'${o.method}'` : "null";
  const ins = psqlExec(`insert into public.tournament_captains (id, tournament_id, user_id, team_name, captain_name, status, captain_verified, payment_method, expected_players) values ('${CAP}', '${T}', '${CAPTAIN}', 'Reds', 'Cass Captain', '${o.status ?? "claim_submitted"}', ${o.verified ?? false}, ${method}, 8)`);
  if (!ins.ok) throw new Error(ins.err);
  h.pushes = [];
}
function cleanup() {
  q(`delete from public.admin_audit_log where detail->>'captain_id' = '${CAP}'`);
  q(`delete from public.tournament_roster_prelim where tournament_id = '${T}'`);
  q(`delete from public.tournament_captains where tournament_id = '${T}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  q(`delete from public.profiles where id = '${CAPTAIN}'`);
  q(`delete from auth.users where id = '${CAPTAIN}'`);
}
const act = async (action: string) => {
  const res = await adminPost(new Request("https://site.test/api/admin/tournaments", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ action, captain_id: CAP, tournament_id: T }) }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};
const claim = async () => {
  h.user = CAPTAIN;
  const res = await submitClaim(new Request("https://site.test/api/tournament/captain/submit-claim", { method: "POST", headers: { authorization: "Bearer t" }, body: JSON.stringify({ captainName: "Cass Captain", captainInstagram: "@cass", teamName: "Reds Again", expectedPlayers: 9, service_region: "CT" }) }));
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
};

afterAll(() => {
  q("drop index if exists public.tournament_captains_probe_user_key");
});

describe.skipIf(!SQL_TESTS_ENABLED)("production's status rule is in the scratch database exactly as written", () => {
  it("nine values, and 'claim_rejected' is not one of them", () => {
    const d = statusDef();
    for (const s of ["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled"]) expect(d).toContain(`'${s}'`);
    expect(d).not.toContain("claim_rejected");
    expect((d.match(/'[a-z_]+'::text/g) ?? []).length).toBe(9);
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("production today (the migration is not applied)", () => {
  beforeEach(() => seed());
  afterEach(cleanup);

  it("Reject is refused by the database: the answer is an error, the claim stays as it was, nobody is told", async () => {
    const before = row();
    const r = await act("reject_captain_claim");
    expect(r.status).toBe(500);
    expect(String(r.json.error)).toContain("tournament_captains_status_check");
    expect(row()).toEqual(before);
    expect(h.pushes).toHaveLength(0);
  });

  it("every other status the code writes is accepted: claim, approve, pay, expire", async () => {
    expect((await act("approve_captain_claim")).status).toBe(200);
    expect(row()).toMatchObject({ status: "claim_submitted", captain_verified: true });
    for (const s of ["payment_pending", "payment_received", "released_expired", "claim_submitted"]) {
      expect(q(`update public.tournament_captains set status = '${s}' where id = '${CAP}'`).ok, s).toBe(true);
    }
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("with the migration applied", () => {
  beforeAll(() => {
    const r = psqlScript(MIGRATION);
    if (!r.ok) throw new Error(r.err);
  });
  afterAll(() => {
    cleanup();
    q(OLD_STATUS_RULE);
  });
  beforeEach(() => seed());
  afterEach(cleanup);

  it("the rule is the nine production values plus claim_rejected, nothing else", () => {
    const d = statusDef();
    for (const s of ["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled", "claim_rejected"]) expect(d).toContain(`'${s}'`);
    expect((d.match(/'[a-z_]+'::text/g) ?? []).length).toBe(10);
    const bad = q(`update public.tournament_captains set status = 'rejected' where id = '${CAP}'`);
    expect(bad.ok).toBe(false);
    expect(bad.err).toContain("tournament_captains_status_check");
  });

  it("Reject works: the claim is rejected, not approved, and the captain gets the plain push once", async () => {
    const r = await act("reject_captain_claim");
    expect(r).toMatchObject({ status: 200, json: { ok: true, changed: true } });
    expect(row()).toMatchObject({ status: "claim_rejected", captain_verified: false });
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]!.ids).toEqual([CAPTAIN]);
    expect(h.pushes[0]!.msg.title).toBe("Team claim not approved");
    // pressing it again changes nothing and says nothing
    expect(await act("reject_captain_claim")).toMatchObject({ status: 200, json: { ok: true, changed: false } });
    expect(h.pushes).toHaveLength(1);
  });

  it("Reject refuses a team that has paid, and the paid team is untouched", async () => {
    for (const status of ["payment_received", "roster_pending", "confirmed"]) {
      seed({ status, verified: true, method: "stripe" });
      const r = await act("reject_captain_claim");
      expect(r.status, status).toBe(409);
      expect(r.json.code).toBe("team_paid");
      expect(row()).toMatchObject({ status, payment_method: "stripe" });
      expect(h.pushes).toHaveLength(0);
    }
  });

  it("Approve works for a waiting claim, is idempotent, and refuses a rejected one", async () => {
    expect(await act("approve_captain_claim")).toMatchObject({ status: 200, json: { changed: true } });
    expect(row()).toMatchObject({ status: "claim_submitted", captain_verified: true });
    expect(h.pushes).toHaveLength(1);
    expect(await act("approve_captain_claim")).toMatchObject({ status: 200, json: { changed: false } });
    expect(h.pushes).toHaveLength(1);
    seed();
    await act("reject_captain_claim");
    const late = await act("approve_captain_claim");
    expect(late.status).toBe(409);
    expect(late.json.code).toBe("claim_closed");
    expect(row()).toMatchObject({ status: "claim_rejected", captain_verified: false });
  });

  it("a rejected captain can send a new claim, which goes back to waiting for staff", async () => {
    await act("reject_captain_claim");
    const r = await claim();
    expect(r.status, JSON.stringify(r.json)).toBe(200);
    expect(row()).toMatchObject({ status: "claim_submitted", captain_verified: false, team_name: "Reds Again", expected_players: 9 });
    // and staff can then approve the new claim
    expect(await act("approve_captain_claim")).toMatchObject({ status: 200, json: { changed: true } });
  });

  it("Mark paid and Undo paid still work end to end (the payment method rule allows manual)", async () => {
    seed({ status: "claim_submitted", verified: true });
    const marked = await act("mark_captain_paid");
    expect(marked, JSON.stringify(marked.json)).toMatchObject({ status: 200, json: { ok: true, changed: true } });
    expect(row()).toMatchObject({ status: "payment_received", payment_method: "manual" });
    const undone = await act("undo_captain_paid");
    expect(undone).toMatchObject({ status: 200, json: { ok: true, changed: true } });
    expect(row()).toMatchObject({ status: "claim_submitted", payment_method: null, captain_verified: true });
    expect(audits()).toBe(2);
    expect(h.pushes.map((p) => p.msg.title)).toEqual(["Payment received", "Payment marked as not received"]);
  });

  it("the migration is safe to run twice and leaves one rule", () => {
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(one("select count(*) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_status_check'")).toBe("1");
    expect(statusDef()).toContain("claim_rejected");
  });

  it("it leaves the payment method rule alone", () => {
    expect(one("select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check'")).toContain("'manual'");
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("the rollback block", () => {
  const lines = MIGRATION.split("\n");
  const rollback = lines
    .slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END"))
    .map((l) => l.replace(/^--\s?/, ""))
    .join("\n");
  beforeAll(() => {
    expect(psqlScript(MIGRATION).ok).toBe(true);
  });
  afterAll(() => {
    cleanup();
    q(OLD_STATUS_RULE);
  });
  beforeEach(() => seed());
  afterEach(cleanup);

  it("refuses while a claim is rejected, changes nothing and says how many", async () => {
    await act("reject_captain_claim");
    const r = psqlScript(rollback);
    expect(r.ok).toBe(false);
    expect(r.err).toContain("rollback refused");
    expect(r.err).toMatch(/1 claim\(s\)/);
    expect(statusDef()).toContain("claim_rejected");
    expect(row().status).toBe("claim_rejected");
  });

  it("with no rejected claim it restores exactly the nine values, and Reject is refused by the database again; the migration can be applied again", async () => {
    expect(psqlScript(rollback).ok).toBe(true);
    const d = statusDef();
    expect(d).not.toContain("claim_rejected");
    expect((d.match(/'[a-z_]+'::text/g) ?? []).length).toBe(9);
    expect((await act("reject_captain_claim")).status).toBe(500);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(statusDef()).toContain("claim_rejected");
  });

  it("moving the rejected claim to another status first makes the rollback possible", async () => {
    await act("reject_captain_claim");
    expect(psqlScript(rollback).ok).toBe(false);
    q(`update public.tournament_captains set status = 'released_expired' where id = '${CAP}'`);
    expect(psqlScript(rollback).ok).toBe(true);
  });
});

describe("the migration file", () => {
  it("is numbered after every other migration, with the rollback and the read only checks at the top", () => {
    const names = readdirSyncSorted();
    expect(names[names.length - 1]).toBe("20261204000000_tournament_captains_status_claim_rejected.sql");
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain("ROLLBACK");
    expect(head).toContain("rollback refused");
    expect(head).toContain("status = 'claim_rejected'");
    expect(head).toContain("pg_get_constraintdef");
    expect(MIGRATION).toContain("to_regclass('public.tournament_captains')");
    expect(MIGRATION).toContain("drop constraint if exists tournament_captains_status_check");
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n"));
    expect(live).toMatch(/^begin;$/m);
    expect(live).toMatch(/^commit;$/m);
    expect(live).not.toContain("payment_method_check");
    // every existing value is kept
    for (const s of ["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled", "claim_rejected"]) expect(live).toContain(`'${s}'`);
    expect(MIGRATION.toLowerCase()).not.toMatch(/drop table|truncate|delete from/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});

import { readdirSync } from "node:fs";
function readdirSyncSorted(): string[] {
  return readdirSync(new URL("../../supabase/migrations", import.meta.url)).filter((n) => n.endsWith(".sql")).sort();
}
// pgClient is imported for its side-effect free helpers only
void pgClient;
