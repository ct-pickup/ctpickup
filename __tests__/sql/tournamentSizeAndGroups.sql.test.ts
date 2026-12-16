import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec, psqlScript } from "./pgClient";

/**
 * The size and groups migration against the scratch Postgres: twice, the check rules it owns, the max_teams rule it replaces
 * (production may have one that stops 13 to 16 teams), and its rollback.
 */
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261206000000_tournament_size_and_groups.sql", import.meta.url), "utf8");
const T = uuid(6100);
const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rollbackSql = () => {
  const lines = MIGRATION.split("\n");
  return lines.slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END")).map((l) => l.replace(/^--\s?/, "")).join("\n");
};
const cols = () =>
  one(`select count(*) from information_schema.columns where table_schema='public' and
       (table_name, column_name) in (('tournaments','group_layout'),('tournaments','group_meetings'),('tournaments','group_fields'),('tournament_matches','round_number'),('tournament_group_members','tiebreak_draw'))`);

function reset() {
  q(rollbackSql());
  q("alter table public.tournaments drop constraint if exists tournaments_max_teams_range_check");
  q("alter table public.tournaments drop constraint if exists prod_max_teams_check");
  q("alter table public.tournaments add column if not exists max_teams integer");
  q(`delete from public.tournaments where id = '${T}'`);
  q(`insert into public.tournaments (id, title, slug, is_active, max_teams) values ('${T}', 'Frost Cup', 'frost-cup', true, 12)`);
}

describe.skipIf(!SQL_TESTS_ENABLED)("tournament size and groups migration", () => {
  beforeEach(reset);
  afterEach(() => {
    q(`delete from public.tournaments where id = '${T}'`);
    q(rollbackSql());
    q("alter table public.tournaments drop constraint if exists tournaments_max_teams_range_check");
    q("alter table public.tournaments drop constraint if exists prod_max_teams_check");
  });

  it("adds the five columns, leaves every existing tournament empty, and is safe to run twice", () => {
    expect(cols()).toBe("0");
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(cols()).toBe("5");
    expect(one(`select group_layout is null and group_meetings is null and group_fields is null from public.tournaments where id = '${T}'`)).toBe("t");
  });

  it("the check rules it owns allow our values and refuse others", () => {
    psqlScript(MIGRATION);
    const upd = (set: string) => q(`update public.tournaments set ${set} where id = '${T}'`).ok;
    expect(upd("group_layout = '7,7'")).toBe(true);
    expect(upd("group_layout = null")).toBe(true);
    expect(upd("group_layout = 'seven'")).toBe(false);
    expect(upd("group_meetings = 2")).toBe(true);
    expect(upd("group_meetings = 3")).toBe(false);
    expect(upd("group_fields = 8")).toBe(true);
    expect(upd("group_fields = 9")).toBe(false);
    expect(upd("group_fields = 0")).toBe(false);
  });

  it("a production rule that stops more than 12 teams is replaced by 8 to 16 (and 17 is still refused)", () => {
    q("alter table public.tournaments add constraint prod_max_teams_check check (max_teams between 8 and 12)");
    expect(q(`update public.tournaments set max_teams = 14 where id = '${T}'`).ok).toBe(false);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(one("select count(*) from pg_constraint where conname = 'prod_max_teams_check'")).toBe("0");
    expect(one("select count(*) from pg_constraint where conname = 'tournaments_max_teams_range_check'")).toBe("1");
    expect(q(`update public.tournaments set max_teams = 14 where id = '${T}'`).ok).toBe(true);
    expect(q(`update public.tournaments set max_teams = 16 where id = '${T}'`).ok).toBe(true);
    expect(q(`update public.tournaments set max_teams = 17 where id = '${T}'`).ok).toBe(false);
    expect(q(`update public.tournaments set max_teams = 7 where id = '${T}'`).ok).toBe(false);
  });

  it("an old row outside the range cannot make the migration fail", () => {
    q(`update public.tournaments set max_teams = 4 where id = '${T}'`);
    expect(psqlScript(MIGRATION).ok).toBe(true);
  });

  it("the rollback removes the columns and our rules, and the migration can be applied again", () => {
    psqlScript(MIGRATION);
    expect(psqlScript(rollbackSql()).ok).toBe(true);
    expect(cols()).toBe("0");
    expect(one("select count(*) from pg_constraint where conname in ('tournaments_group_layout_check','tournaments_group_meetings_check','tournaments_group_fields_check')")).toBe("0");
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(cols()).toBe("5");
  });
});

describe("the migration file", () => {
  it("has its rollback and read only checks at the top, guards every table, and only adds", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain(">>> ROLLBACK BEGIN");
    expect(head).toContain("READ ONLY CHECKS");
    expect(head).toContain("pg_get_constraintdef");
    for (const t of ["tournaments", "tournament_matches", "tournament_group_members"]) expect(MIGRATION).toContain(`to_regclass('public.${t}')`);
    expect(MIGRATION).toContain("notify pgrst, 'reload schema'");
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n")).toLowerCase();
    expect(live).not.toMatch(/drop column|drop table|truncate|delete from/);
    // none of the values production constrains is touched
    expect(live).not.toMatch(/tournament_captains|tournament_payments|chat_rooms|service_region|payment_method/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});
