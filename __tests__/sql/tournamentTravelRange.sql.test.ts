import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec, psqlScript } from "./pgClient";

vi.mock("@/lib/server/runtimeClients", async () => {
  const { pgClient: client } = await import("./pgClient");
  return { getSupabaseAdmin: () => client() };
});

import { pgClient } from "./pgClient";
import { loadTournamentTravel } from "../../lib/tournament/travelRange";
import { setTravelRange } from "../../lib/tournament/adminTournamentSettings";

/**
 * The travel range column against the scratch Postgres: the migration (twice, then its rollback) and the real settings code with the column
 * missing (production today) and present (after the migration).
 */
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261205000000_tournament_invite_travel_range.sql", import.meta.url), "utf8");
const T = uuid(5100);
const ADMIN = uuid(5101);

const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rollbackSql = () => {
  const lines = MIGRATION.split("\n");
  return lines.slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END")).map((l) => l.replace(/^--\s?/, "")).join("\n");
};
const hasColumn = () => one("select count(*) from information_schema.columns where table_schema='public' and table_name='tournaments' and column_name='invite_max_drive_minutes'") === "1";

function seed() {
  cleanup();
  q(`insert into auth.users (id) values ('${ADMIN}') on conflict do nothing`);
  q(`insert into public.profiles (id, approved, is_admin) values ('${ADMIN}', true, true) on conflict (id) do update set is_admin = true`);
  q(`insert into public.tournaments (id, title, slug, is_active, venue, service_region) values ('${T}', 'Frost Cup', 'frost-cup', true, 'New Haven SoccerRoof', 'CT')`);
}
function cleanup() {
  q(`delete from public.admin_audit_log where actor_id = '${ADMIN}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  q(`delete from public.profiles where id = '${ADMIN}'`);
  q(`delete from auth.users where id = '${ADMIN}'`);
  q(rollbackSql());
}

describe.skipIf(!SQL_TESTS_ENABLED)("tournament travel range column", () => {
  beforeEach(seed);
  afterEach(cleanup);

  it("production today (no column): everything reads as the 90 minute default and changing it says what is needed", async () => {
    expect(hasColumn()).toBe(false);
    const t = await loadTournamentTravel(pgClient() as never, T);
    expect(t.ok && t.info.range).toMatchObject({ limitMinutes: 90, isDefault: true, columnMissing: true });
    const r = await setTravelRange(pgClient() as never, { actorId: ADMIN, tournamentId: T, anyone: true });
    expect(r).toMatchObject({ ok: false, status: 503, code: "needs_migration" });
  });

  it("the migration adds the column, keeps existing rows empty, and is safe to run twice", () => {
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(hasColumn()).toBe(true);
    expect(one(`select invite_max_drive_minutes is null from public.tournaments where id = '${T}'`)).toBe("t");
  });

  it("the check rule allows empty, 0 and 15 to 300, and refuses anything else", () => {
    psqlScript(MIGRATION);
    for (const v of ["null", "0", "15", "90", "300"]) expect(q(`update public.tournaments set invite_max_drive_minutes = ${v} where id = '${T}'`).ok, v).toBe(true);
    for (const v of ["1", "14", "301", "-5"]) expect(q(`update public.tournaments set invite_max_drive_minutes = ${v} where id = '${T}'`).ok, v).toBe(false);
  });

  it("after the migration the admin code saves and reads every kind of setting, and logs it", async () => {
    psqlScript(MIGRATION);
    const c = pgClient() as never;
    expect(await setTravelRange(c, { actorId: ADMIN, tournamentId: T, minutes: 120 })).toMatchObject({ ok: true, data: { range: { limitMinutes: 120 } } });
    expect(await setTravelRange(c, { actorId: ADMIN, tournamentId: T, anyone: true })).toMatchObject({ ok: true, data: { range: { limitMinutes: null } } });
    expect(one(`select invite_max_drive_minutes from public.tournaments where id = '${T}'`)).toBe("0");
    expect(await setTravelRange(c, { actorId: ADMIN, tournamentId: T, reset: true })).toMatchObject({ ok: true, data: { range: { limitMinutes: 90, isDefault: true } } });
    expect(one(`select count(*) from public.admin_audit_log where actor_id = '${ADMIN}' and action = 'tournament_travel_range_set'`)).toBe("3");
  });

  it("the rollback removes the column and the rule, and the migration can be applied again", () => {
    psqlScript(MIGRATION);
    expect(psqlScript(rollbackSql()).ok).toBe(true);
    expect(hasColumn()).toBe(false);
    expect(one("select count(*) from pg_constraint where conname = 'tournaments_invite_max_drive_minutes_check'")).toBe("0");
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(hasColumn()).toBe(true);
  });
});

describe("the migration file", () => {
  it("is numbered after every other migration, has its rollback and read only checks at the top, and only adds", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain(">>> ROLLBACK BEGIN");
    expect(head).toContain("select column_name from information_schema.columns");
    expect(MIGRATION).toContain("to_regclass('public.tournaments')");
    expect(MIGRATION).toContain("notify pgrst, 'reload schema'");
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n")).toLowerCase();
    expect(live).not.toMatch(/drop column|drop table|rename|truncate|delete from/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});
