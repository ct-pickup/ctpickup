import { readdirSync, readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { pgClient, psqlExec, psqlScript } from "./pgClient";

// The chat room and the push do not touch tournament_captains; they need tables the scratch database does not have.
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ ensureTournamentTeamRoom: async () => null, addUserToTournamentTeamRoom: async () => undefined }));
vi.mock("@/lib/push/sendExpoPush", () => ({ sendPushToUsers: async () => ({ tokens: 0 }) }));

import { markCaptainPaid, undoCaptainPaid } from "../../lib/tournament/manualPayment";

/**
 * Mark paid and Undo paid, run for real against the scratch Postgres, which carries production's two CHECK constraints on
 * tournament_captains (scratch-setup/06). The scratch database starts as production is today: WITHOUT the fix migration. Tests that need the fix
 * apply it themselves and put the old rule back afterwards.
 */
const MIGRATION_FILE = "supabase/migrations/20261202000000_tournament_captains_payment_method_manual.sql";
const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const MIGRATION = read(MIGRATION_FILE);

const T = uuid(4100);
const CAP = uuid(4101);
const USER = uuid(4102);
const ADMIN = uuid(4103);
const MEMBER = uuid(4104);

const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const def = () => one("select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check'");
const row = () => JSON.parse(one(`select coalesce(json_agg(c), '[]') from public.tournament_captains c where id = '${CAP}'`))[0] as Record<string, unknown>;
const audits = () => Number(one(`select count(*) from public.admin_audit_log where detail->>'captain_id' = '${CAP}'`));

/** The rollback block of the migration, with the leading "-- " removed. */
function rollbackScript(): string {
  const lines = MIGRATION.split("\n");
  const a = lines.indexOf("-- >>> ROLLBACK BEGIN");
  const b = lines.indexOf("-- <<< ROLLBACK END");
  return lines.slice(a + 1, b).map((l) => l.replace(/^--\s?/, "")).join("\n");
}
const OLD_RULE = "ALTER TABLE public.tournament_captains DROP CONSTRAINT IF EXISTS tournament_captains_payment_method_check; ALTER TABLE public.tournament_captains ADD CONSTRAINT tournament_captains_payment_method_check CHECK (payment_method = ANY (ARRAY['stripe','zelle','paypal']));";

function seed(o: { status?: string; verified?: boolean; method?: string | null; mode?: string; matches?: boolean; slug?: string } = {}) {
  cleanup();
  q(`insert into public.tournaments (id, title, slug, is_active, payment_mode) values ('${T}', 'Fall', '${o.slug ?? "fall-classic"}', true, '${o.mode ?? "manual"}')`);
  q(`insert into auth.users (id) values ('${USER}'), ('${MEMBER}') on conflict do nothing`);
  const status = o.status ?? "claim_submitted";
  const method = o.method === undefined ? "null" : o.method === null ? "null" : `'${o.method}'`;
  const err = psqlExec(`insert into public.tournament_captains (id, tournament_id, user_id, team_name, captain_name, status, captain_verified, payment_method, expected_players) values ('${CAP}', '${T}', '${USER}', 'Reds', 'Rae R', '${status}', ${o.verified ?? true}, ${method}, 12)`);
  if (!err.ok) throw new Error(err.err);
  q(`insert into public.tournament_roster (captain_id, user_id, status) values ('${CAP}', '${MEMBER}', 'accepted')`);
  if (o.matches) q(`insert into public.tournament_matches (tournament_id, stage, match_number) values ('${T}', 'group', 1)`);
}
function cleanup() {
  q(`delete from public.admin_audit_log where detail->>'captain_id' = '${CAP}'`);
  q(`delete from public.tournament_roster where captain_id = '${CAP}'`); // the roster table has no cascade here (production's shape)
  q(`delete from public.tournament_matches where tournament_id = '${T}'`);
  q(`delete from public.tournaments where id = '${T}'`); // captains go with it
  q(`delete from auth.users where id in ('${USER}', '${MEMBER}')`);
}
const mark = () => markCaptainPaid(pgClient(), { tournamentId: T, captainId: CAP, actorId: ADMIN });
const undo = () => undoCaptainPaid(pgClient(), { tournamentId: T, captainId: CAP, actorId: ADMIN });

describe.skipIf(!SQL_TESTS_ENABLED)("production's two constraints are in the scratch database exactly as written", () => {
  it("payment_method allows stripe, zelle and paypal only; status allows the nine production values only", () => {
    const pm = def();
    expect(pm).toMatch(/stripe/);
    expect(pm).toMatch(/zelle/);
    expect(pm).toMatch(/paypal/);
    expect(pm).not.toMatch(/manual/);
    const st = one("select pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_status_check'");
    for (const s of ["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled"]) expect(st).toContain(`'${s}'`);
    expect((st.match(/'[a-z_]+'::text/g) ?? []).length).toBe(9);
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("production today (the migration is not applied): Mark paid is refused by the database", () => {
  beforeEach(() => seed());
  afterEach(cleanup);

  it("Mark paid fails with production's own error, and the team stays exactly as it was", async () => {
    const before = row();
    const r = await mark();
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.status).toBe(500);
      expect(r.error).toContain("violates check constraint");
      expect(r.error).toContain("tournament_captains_payment_method_check");
    }
    expect(row()).toEqual(before);
    expect(audits()).toBe(0);
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("with the migration applied", () => {
  beforeAll(() => {
    const r = psqlScript(MIGRATION);
    if (!r.ok) throw new Error(r.err);
  });
  afterAll(() => {
    cleanup();
    q(OLD_RULE); // the scratch database goes back to production's rule
  });
  beforeEach(() => seed());
  afterEach(cleanup);

  it("the rule is stripe, zelle, paypal and manual, and nothing else", () => {
    const d = def();
    for (const v of ["stripe", "zelle", "paypal", "manual"]) expect(d).toContain(`'${v}'`);
    expect(q("update public.tournament_captains set payment_method = 'cash' where false").ok).toBe(true); // no row, no check
    const bad = q(`update public.tournament_captains set payment_method = 'cash' where id = '${CAP}'`);
    expect(bad.ok).toBe(false);
    expect(bad.err).toContain("tournament_captains_payment_method_check");
    expect(q(`update public.tournament_captains set payment_method = 'manual' where id = '${CAP}'`).ok).toBe(true);
  });

  it("Mark paid succeeds in manual mode and writes only values both constraints allow", async () => {
    const r = await mark();
    expect(r).toMatchObject({ ok: true, changed: true, status: "payment_received" });
    const c = row();
    expect(c.status).toBe("payment_received");
    expect(c.payment_method).toBe("manual");
    expect(typeof c.payment_received_at).toBe("string");
    expect(c.players_paid).toBe(2); // the captain and one accepted player
    expect(["stripe", "zelle", "paypal", "manual"]).toContain(c.payment_method);
    expect(["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled"]).toContain(c.status);
    expect(audits()).toBe(1);
    // the database itself agrees the row is valid under both rules
    expect(q("alter table public.tournament_captains validate constraint tournament_captains_status_check").ok).toBe(true);
  });

  it("Mark paid is idempotent: a second press changes nothing and writes no second audit line", async () => {
    await mark();
    const before = row();
    const again = await mark();
    expect(again).toMatchObject({ ok: true, changed: false, status: "payment_received" });
    expect(row()).toEqual(before);
    expect(audits()).toBe(1);
  });

  it("Mark paid is still refused for a Stripe tournament, an unapproved claim and a closed claim", async () => {
    seed({ mode: "stripe" });
    expect(await mark()).toMatchObject({ ok: false, code: "not_manual" });
    seed({ verified: false });
    expect(await mark()).toMatchObject({ ok: false, code: "not_approved" });
    seed({ status: "released_expired" });
    expect(await mark()).toMatchObject({ ok: false, code: "claim_closed" });
    expect(row().payment_method).toBeNull();
  });

  it("Undo paid puts the team back to approved and unpaid, with nulls the constraint accepts, and is idempotent", async () => {
    await mark();
    const r = await undo();
    expect(r).toMatchObject({ ok: true, changed: true, status: "claim_submitted" });
    expect(row()).toMatchObject({ status: "claim_submitted", payment_method: null, payment_received_at: null, captain_verified: true });
    expect(await undo()).toMatchObject({ ok: true, changed: false });
    expect(audits()).toBe(2); // mark paid, undo paid
    // and it can be marked paid again
    expect(await mark()).toMatchObject({ ok: true, changed: true });
  });

  it("Undo paid never undoes a card payment, and not once a bracket exists", async () => {
    seed({ status: "payment_received", method: "stripe" });
    expect(await undo()).toMatchObject({ ok: false, code: "not_manual_payment" });
    expect(row()).toMatchObject({ status: "payment_received", payment_method: "stripe" });
    seed({ status: "payment_received", method: "manual", matches: true });
    expect(await undo()).toMatchObject({ ok: false, code: "bracket_exists" });
    expect(row().payment_method).toBe("manual");
  });

  it("the migration is safe to run twice and leaves one rule", () => {
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(one("select count(*) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check'")).toBe("1");
    expect(def()).toContain("'manual'");
  });

  it("it leaves the status rule alone: a value production does not allow is still refused", () => {
    // KNOWN, and reported with this change: 'claim_rejected' (the admin Reject action) is not in production's status rule.
    const r = q(`update public.tournament_captains set status = 'claim_rejected' where id = '${CAP}'`);
    expect(r.ok).toBe(false);
    expect(r.err).toContain("tournament_captains_status_check");
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("the rollback block", () => {
  beforeAll(() => {
    expect(psqlScript(MIGRATION).ok).toBe(true);
  });
  afterAll(() => {
    cleanup();
    q(OLD_RULE);
  });
  beforeEach(() => seed());
  afterEach(cleanup);

  it("refuses while a team is marked paid by hand, changes nothing, and says why", async () => {
    await mark();
    expect(row().payment_method).toBe("manual");
    const r = psqlScript(rollbackScript());
    expect(r.ok).toBe(false);
    expect(r.err).toContain("rollback refused");
    expect(r.err).toMatch(/1 team\(s\)/);
    expect(def()).toContain("'manual'"); // the new rule is still there
    expect(row().payment_method).toBe("manual");
    // the refusal rolled back as a whole
    expect(one("select count(*) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and conname = 'tournament_captains_payment_method_check'")).toBe("1");
  });

  it("with no manual team it restores exactly the old three values, and Mark paid is refused by the database again", async () => {
    const r = psqlScript(rollbackScript());
    expect(r.ok).toBe(true);
    const d = def();
    expect(d).toContain("'stripe'");
    expect(d).toContain("'zelle'");
    expect(d).toContain("'paypal'");
    expect(d).not.toContain("'manual'");
    const m = await mark();
    expect(m.ok).toBe(false);
    // and the migration can be applied again afterwards
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(def()).toContain("'manual'");
  });

  it("an Undo paid first makes the rollback possible", async () => {
    await mark();
    expect(psqlScript(rollbackScript()).ok).toBe(false);
    await undo();
    expect(psqlScript(rollbackScript()).ok).toBe(true);
    expect(def()).not.toContain("'manual'");
  });
});

describe("the migration file", () => {
  it("is numbered after the migration that was last when it was written, and no other migration shares its number", () => {
    const names = readdirSync(new URL("../../supabase/migrations", import.meta.url)).filter((n) => n.endsWith(".sql")).sort();
    const mine = "20261202000000_tournament_captains_payment_method_manual.sql";
    expect(names).toContain(mine);
    expect(names.filter((n) => n.startsWith("20261202000000"))).toEqual([mine]);
    expect(names.indexOf(mine)).toBeGreaterThan(names.indexOf("20261201000000_tournament_group_members_hide_draw_columns.sql"));
  });
  it("has the rollback block and the read only checks at the top, a guard, a transaction, and touches only the payment method rule", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain("ROLLBACK");
    expect(head).toContain("rollback refused");
    expect(head).toContain("payment_method = 'manual'");
    expect(head).toContain("pg_get_constraintdef");
    expect(MIGRATION).toContain("to_regclass('public.tournament_captains')");
    expect(MIGRATION).toContain("drop constraint if exists tournament_captains_payment_method_check");
    expect(MIGRATION).toMatch(/array\['stripe','zelle','paypal','manual'\]/);
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n"));
    expect(live).not.toContain("status_check");
    expect(live).toMatch(/^begin;$/m);
    expect(live).toMatch(/^commit;$/m);
    expect(MIGRATION.toLowerCase()).not.toMatch(/drop table|truncate|delete from/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
  it("the scratch setup carries both production constraints and does not apply the fix", () => {
    const six = read("__tests__/sql/scratch-setup/06_tournament_captains_prod_constraints.sql");
    expect(six).toContain("CHECK (payment_method = ANY (ARRAY['stripe','zelle','paypal']))");
    expect(six).toContain("CHECK (status = ANY (ARRAY['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']))");
    expect(read("__tests__/sql/scratch-setup/setup.sh")).not.toContain("20261202000000");
  });
});
