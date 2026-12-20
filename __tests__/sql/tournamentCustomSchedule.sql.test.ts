import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec, psqlScript } from "./pgClient";

/**
 * The custom schedule migration (tournaments.tiebreak_rule, tournament_matches.field_number) against the scratch Postgres: twice, with
 * existing rows untouched, no constrained value changed, and its rollback.
 */
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261220000000_tournament_custom_schedule.sql", import.meta.url), "utf8");
const T = uuid(6200);
const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rollbackSql = () => {
  const lines = MIGRATION.split("\n");
  return lines.slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END")).map((l) => l.replace(/^--\s?/, "")).join("\n");
};
const cols = () =>
  one(`select count(*) from information_schema.columns where table_schema='public' and (table_name, column_name) in (('tournaments','tiebreak_rule'),('tournament_matches','field_number'))`);

function reset() {
  q(rollbackSql());
  q(`delete from public.tournament_matches where tournament_id = '${T}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  q(`insert into public.tournaments (id, title, slug, is_active) values ('${T}', 'Frost Cup', 'frost-cup-sql', true)`);
  q(`insert into public.tournament_matches (tournament_id, stage, match_number) values ('${T}', 'group', 1)`);
}

describe.skipIf(!SQL_TESTS_ENABLED)("tournament custom schedule migration", () => {
  beforeEach(reset);
  afterEach(() => {
    q(`delete from public.tournament_matches where tournament_id = '${T}'`);
    q(`delete from public.tournaments where id = '${T}'`);
    q(rollbackSql());
  });

  it("adds the two columns, leaves every existing row empty, and is safe to run twice", () => {
    expect(cols()).toBe("0");
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(cols()).toBe("2");
    expect(one(`select tiebreak_rule is null from public.tournaments where id = '${T}'`)).toBe("t");
    expect(one(`select field_number is null from public.tournament_matches where tournament_id = '${T}'`)).toBe("t");
  });

  it("the columns take the values the app writes, and keep them", () => {
    psqlScript(MIGRATION);
    expect(q(`update public.tournaments set tiebreak_rule = 'frost_cup' where id = '${T}'`).ok).toBe(true);
    expect(q(`update public.tournament_matches set field_number = 4 where tournament_id = '${T}'`).ok).toBe(true);
    expect(one(`select tiebreak_rule from public.tournaments where id = '${T}'`)).toBe("frost_cup");
    expect(one(`select field_number from public.tournament_matches where tournament_id = '${T}'`)).toBe("4");
    // applying it again does not clear what is saved
    psqlScript(MIGRATION);
    expect(one(`select tiebreak_rule from public.tournaments where id = '${T}'`)).toBe("frost_cup");
    expect(one(`select field_number from public.tournament_matches where tournament_id = '${T}'`)).toBe("4");
  });

  it("the rollback removes both columns, and the migration can be applied again", () => {
    psqlScript(MIGRATION);
    expect(psqlScript(rollbackSql()).ok).toBe(true);
    expect(cols()).toBe("0");
    expect(psqlScript(rollbackSql()).ok).toBe(true); // safe to run twice
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(cols()).toBe("2");
  });

  it("does not fail when a table is not there yet (to_regclass guards)", () => {
    const guarded = psqlScript(MIGRATION.replace(/public\.tournaments\b/g, "public.no_such_table_a").replace(/public\.tournament_matches\b/g, "public.no_such_table_b").replace(/table_name = 'tournaments'/g, "table_name = 'no_such_table_a'").replace(/table_name = 'tournament_matches'/g, "table_name = 'no_such_table_b'"));
    expect(guarded.ok).toBe(true);
    expect(cols()).toBe("0");
  });
});

describe("the migration file", () => {
  it("has its rollback and read only checks at the top, guards every table, and only adds", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain(">>> ROLLBACK BEGIN");
    expect(head).toContain("READ ONLY CHECKS");
    for (const t of ["tournaments", "tournament_matches"]) expect(MIGRATION).toContain(`to_regclass('public.${t}')`);
    expect(MIGRATION).toContain("notify pgrst, 'reload schema'");
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n")).toLowerCase();
    expect(live).not.toMatch(/drop column|drop table|truncate|delete from|drop constraint|add constraint/);
    // none of the values production constrains is touched
    expect(live).not.toMatch(/tournament_captains|tournament_payments|chat_rooms|service_region|payment_method/);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});
