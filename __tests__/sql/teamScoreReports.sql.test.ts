import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { psqlExec, psqlScript } from "./pgClient";

/**
 * The team score reports migration (tournament_report_links, tournament_match_reports) against the scratch Postgres, which has
 * production's real rules on tournament_captains: twice, the table rules the app relies on, server-only access, cascades, rollback.
 */
const MIGRATION = readFileSync(new URL("../../supabase/migrations/20261221000000_team_score_reports.sql", import.meta.url), "utf8");
const T = uuid(6300);
const CAP_A = uuid(6301);
const CAP_B = uuid(6302);
const M1 = uuid(6310);
const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const rollbackSql = () => {
  const lines = MIGRATION.split("\n");
  return lines.slice(lines.indexOf("-- >>> ROLLBACK BEGIN") + 1, lines.indexOf("-- <<< ROLLBACK END")).map((l) => l.replace(/^--\s?/, "")).join("\n");
};
const tables = () => one(`select count(*) from information_schema.tables where table_schema='public' and table_name in ('tournament_report_links','tournament_match_reports')`);
const captainRules = () => one(`select string_agg(conname || ':' || pg_get_constraintdef(oid), '|' order by conname) from pg_constraint where conrelid = 'public.tournament_captains'::regclass and contype = 'c'`);

function wipe() {
  q(`delete from public.tournament_matches where tournament_id = '${T}'`);
  q(`delete from public.tournament_captains where tournament_id = '${T}'`);
  q(`delete from public.tournaments where id = '${T}'`);
}
// Production's real status rule on tournament_captains (read from the live database), so these tests run under it.
const PRODUCTION_STATUS_RULE = `alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains add constraint tournament_captains_status_check
  check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));`;

function reset() {
  q(rollbackSql());
  wipe();
  psqlScript(PRODUCTION_STATUS_RULE);
  q(`insert into public.tournaments (id, title, slug, is_active) values ('${T}', 'Frost Cup', 'team-reports-sql', true)`);
  q(`insert into public.tournament_captains (id, tournament_id, team_name, status) values ('${CAP_A}', '${T}', 'Mozz FC', 'payment_received'), ('${CAP_B}', '${T}', 'Dawgs FC', 'payment_received')`);
  q(`insert into public.tournament_matches (id, tournament_id, stage, match_number, team_a_id, team_b_id) values ('${M1}', '${T}', 'group', 1, '${CAP_A}', '${CAP_B}')`);
}

describe.skipIf(!SQL_TESTS_ENABLED)("team score reports migration", () => {
  beforeEach(reset);
  afterEach(() => {
    q(rollbackSql());
    wipe();
  });

  it("adds both tables, is safe to run twice, and changes no rule on tournament_captains", () => {
    expect(tables()).toBe("0");
    const rulesBefore = captainRules();
    expect(rulesBefore).toContain("tournament_captains_status_check"); // production's real rule is there
    expect(q(`insert into public.tournament_captains (tournament_id, team_name, status) values ('${T}', 'Nope FC', 'approved')`).ok).toBe(false); // and it still refuses an unknown status
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(tables()).toBe("2");
    expect(captainRules()).toBe(rulesBefore);
    expect(one(`select (select count(*) from public.tournament_report_links) + (select count(*) from public.tournament_match_reports)`)).toBe("0");
  });

  it("one link per team, and one report per team per match: a repeat is refused, so a double tap cannot double count", () => {
    psqlScript(MIGRATION);
    expect(q(`insert into public.tournament_report_links (captain_id, tournament_id, token_hash) values ('${CAP_A}', '${T}', 'h1')`).ok).toBe(true);
    expect(q(`insert into public.tournament_report_links (captain_id, tournament_id, token_hash) values ('${CAP_A}', '${T}', 'h2')`).ok).toBe(false); // one per team
    expect(q(`insert into public.tournament_report_links (captain_id, tournament_id, token_hash) values ('${CAP_B}', '${T}', 'h1')`).ok).toBe(false); // hashes are unique
    expect(one(`select token_version from public.tournament_report_links where captain_id = '${CAP_A}'`)).toBe("1");
    expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_A}', 2, 1)`).ok).toBe(true);
    expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_A}', 2, 1)`).ok).toBe(false);
    expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_B}', 2, 1)`).ok).toBe(true);
    expect(one(`select count(*) from public.tournament_match_reports where match_id = '${M1}'`)).toBe("2");
    expect(one(`select goals::text || ' ' || client_seq from public.tournament_match_reports where captain_id = '${CAP_A}'`)).toBe("[] 0");
  });

  it("refuses a score outside 0 to 99 and a report with no score", () => {
    psqlScript(MIGRATION);
    for (const [a, b] of [[-1, 0], [0, 100], [100, 0]]) {
      expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_A}', ${a}, ${b})`).ok).toBe(false);
    }
    expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a) values ('${T}', '${M1}', '${CAP_A}', 1)`).ok).toBe(false);
    expect(q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_A}', 99, 0)`).ok).toBe(true);
  });

  it("is server only: row level security on, and the public roles can neither read nor write", () => {
    psqlScript(MIGRATION);
    for (const t of ["tournament_report_links", "tournament_match_reports"]) {
      expect(one(`select relrowsecurity from pg_class where oid = 'public.${t}'::regclass`)).toBe("t");
      expect(one(`select count(*) from pg_policies where schemaname = 'public' and tablename = '${t}'`)).toBe("0");
      for (const role of ["anon", "authenticated"]) {
        for (const priv of ["select", "insert", "update", "delete"]) expect(one(`select has_table_privilege('${role}', 'public.${t}', '${priv}')`), `${role} ${priv} ${t}`).toBe("f");
      }
    }
  });

  it("deleting a match removes its reports, and deleting a team removes its link and reports; nothing else is touched", () => {
    psqlScript(MIGRATION);
    q(`insert into public.tournament_report_links (captain_id, tournament_id, token_hash) values ('${CAP_A}', '${T}', 'h1'), ('${CAP_B}', '${T}', 'h2')`);
    q(`insert into public.tournament_match_reports (tournament_id, match_id, captain_id, score_a, score_b) values ('${T}', '${M1}', '${CAP_A}', 2, 1), ('${T}', '${M1}', '${CAP_B}', 2, 1)`);
    q(`delete from public.tournament_matches where id = '${M1}'`);
    expect(one(`select count(*) from public.tournament_match_reports`)).toBe("0");
    expect(one(`select count(*) from public.tournament_report_links`)).toBe("2");
    q(`delete from public.tournament_captains where id = '${CAP_A}'`);
    expect(one(`select count(*) from public.tournament_report_links`)).toBe("1");
    expect(one(`select count(*) from public.tournaments where id = '${T}'`)).toBe("1");
  });

  it("the rollback removes both tables, is safe to run twice, and the migration can be applied again", () => {
    psqlScript(MIGRATION);
    expect(psqlScript(rollbackSql()).ok).toBe(true);
    expect(tables()).toBe("0");
    expect(psqlScript(rollbackSql()).ok).toBe(true);
    expect(psqlScript(MIGRATION).ok).toBe(true);
    expect(tables()).toBe("2");
  });

  it("does not fail when a table it needs is not there yet (to_regclass guards)", () => {
    const guarded = psqlScript(MIGRATION.replace(/public\.tournaments\b/g, "public.no_such_table_a").replace(/public\.tournament_captains\b/g, "public.no_such_table_b").replace(/public\.tournament_matches\b/g, "public.no_such_table_c"));
    expect(guarded.ok).toBe(true);
    expect(tables()).toBe("0");
  });
});

describe("the migration file", () => {
  it("has its rollback and read only checks at the top, guards its tables, only adds, and leaves every existing table and rule alone", () => {
    const head = MIGRATION.slice(0, MIGRATION.indexOf("\nbegin;\n"));
    expect(head).toContain(">>> ROLLBACK BEGIN");
    expect(head).toContain("READ ONLY CHECKS");
    expect(MIGRATION).toContain("notify pgrst, 'reload schema'");
    for (const t of ["tournaments", "tournament_captains", "tournament_matches"]) expect(MIGRATION).toContain(`to_regclass('public.${t}')`);
    const live = MIGRATION.slice(MIGRATION.indexOf("\nbegin;\n")).toLowerCase();
    expect(live).not.toMatch(/drop |truncate|delete from|add constraint|alter table public\.(tournaments|tournament_captains|tournament_matches|tournament_payments|chat_rooms)\b/);
    expect(live).not.toMatch(/payment_method|service_region|room_type/);
    expect(live.match(/create table if not exists/g)).toHaveLength(2);
    expect(MIGRATION.includes("—")).toBe(false);
  });
});
