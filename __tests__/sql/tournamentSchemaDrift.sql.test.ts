import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SQL_TESTS_ENABLED, TEST_DB } from "./harness";

/**
 * The drift query, run for real: a throwaway database is built to have exactly what the query asks for (so it must return nothing), then one
 * table, column, relationship or function is taken away at a time and the query must name exactly that one. The roster rules query is run
 * against the production shaped scratch database.
 */
const QUERY = readFileSync(new URL("../../scripts/tournament-schema/tournament_schema_drift.sql", import.meta.url), "utf8");
const RULES = readFileSync(new URL("../../scripts/tournament-schema/roster_tables_rules.sql", import.meta.url), "utf8");
const NAME = "drift_probe";
const url = (db: string) => TEST_DB.replace(/\/[^/?]*(\?.*)?$/, `/${db}$1`);

function psql(db: string, args: string[], input?: string) {
  const r = spawnSync("psql", [url(db), "-X", "-q", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", ...args], { input, encoding: "utf8" });
  return { out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), ok: r.status === 0 };
}
const drift = () => psql(NAME, ["-f", "-"], QUERY).out.split("\n").filter(Boolean);

function section(name: string): [string, string][] {
  const m = new RegExp(`${name}\\([^)]*\\) as \\(values([^]*?)\\n\\)`).exec(QUERY);
  return [...(m?.[1] ?? "").matchAll(/\('([^']*)',\s*'([^']*)'/g)].map((x) => [x[1]!, x[2]!]);
}

describe.skipIf(!SQL_TESTS_ENABLED)("the drift query returns nothing for a complete database, and names exactly what is taken away", () => {
  beforeAll(() => {
    spawnSync("dropdb", ["--if-exists", NAME]);
    expect(spawnSync("createdb", [NAME]).status).toBe(0);
    const tables = section("need_tables");
    const cols = section("need_cols");
    const rels = section("need_rels").filter(([a]) => a !== "");
    const fns = [...(/need_fns\(fn\) as \(values([^]*?)\n\)/.exec(QUERY)?.[1] ?? "").matchAll(/\('([^']*)'\)/g)].map((x) => x[1]!);
    const ddl: string[] = [];
    for (const [t] of tables) {
      const cs = cols.filter(([ct]) => ct === t).map(([, c]) => c);
      const unique = [...new Set(cs)];
      ddl.push(`create table public."${t}" (${unique.length ? unique.map((c) => `"${c}" text`).join(", ") : "id text"});`);
    }
    // a relationship needs a real foreign key between the two tables
    for (const [a, b] of rels) ddl.push(`alter table public."${a}" add column if not exists fk_probe text; alter table public."${b}" add column if not exists id text; alter table public."${b}" add constraint "${b}_probe_key" unique (id); alter table public."${a}" add constraint "${a}_${b}_probe_fk" foreign key (fk_probe) references public."${b}" (id);`);
    for (const f of fns) ddl.push(`create function public."${f}"() returns void language sql as 'select 1';`);
    const r = psql(NAME, ["-f", "-"], ddl.join("\n"));
    if (!r.ok) throw new Error(r.err);
  });
  afterAll(() => {
    spawnSync("dropdb", ["--if-exists", NAME]);
  });

  it("a database that has everything the code uses: no rows at all", () => {
    expect(drift()).toEqual([]);
  });

  it("a missing column is named, once", () => {
    expect(psql(NAME, ["-c", 'alter table public.tournament_join_requests drop column requester_user_id']).ok).toBe(true);
    const rows = drift();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^missing column\|tournament_join_requests\|requester_user_id\|/);
    psql(NAME, ["-c", "alter table public.tournament_join_requests add column requester_user_id text"]);
    expect(drift()).toEqual([]);
  });

  it("a missing table is named once, and its columns are not listed as well", () => {
    psql(NAME, ["-c", "alter table public.tournament_roster_prelim rename to tournament_roster_prelim_gone"]);
    const rows = drift();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatch(/^missing table\|tournament_roster_prelim\|\|/);
    psql(NAME, ["-c", "alter table public.tournament_roster_prelim_gone rename to tournament_roster_prelim"]);
    expect(drift()).toEqual([]);
  });

  it("a missing function and a missing foreign key are named", () => {
    psql(NAME, ["-c", "drop function public.tournament_sync_match()"]);
    expect(drift().map((r) => r.split("|").slice(0, 2).join("|"))).toEqual(["missing function|tournament_sync_match"]);
    psql(NAME, ["-c", 'create function public.tournament_sync_match() returns void language sql as $$ select 1 $$']);
    const fk = psql(NAME, ["-At", "-c", "select conname from pg_constraint where contype = 'f' and conrelid = 'public.tournament_captains'::regclass"]).out.split("\n")[0]!;
    psql(NAME, ["-c", `alter table public.tournament_captains drop constraint "${fk}"`]);
    expect(drift().map((r) => r.split("|").slice(0, 2).join("|"))).toEqual(["missing relationship (foreign key)|tournament_captains"]);
  });
});

describe.skipIf(!SQL_TESTS_ENABLED)("production's shape: the drift query names the one column that broke Request to join", () => {
  it("on the scratch database (production shaped roster tables) it lists requester_user_id", () => {
    const r = spawnSync("psql", [TEST_DB, "-X", "-q", "-At", "-F", "|", "-f", "-"], { input: QUERY, encoding: "utf8" });
    const rows = (r.stdout ?? "").split("\n").filter(Boolean);
    expect(rows.some((x) => x.startsWith("missing column|tournament_join_requests|requester_user_id|"))).toBe(true);
    // the other two roster tables match what the code needs
    expect(rows.filter((x) => /\|tournament_roster\||\|tournament_roster_prelim\|/.test(x))).toEqual([]);
  });
  it("the roster rules query runs and returns labeled rows, under 100", () => {
    const r = spawnSync("psql", [TEST_DB, "-X", "-q", "-At", "-F", "|", "-f", "-"], { input: RULES, encoding: "utf8" });
    expect(r.status).toBe(0);
    const rows = (r.stdout ?? "").split("\n").filter(Boolean);
    expect(rows.length).toBeGreaterThan(20);
    expect(rows.length).toBeLessThan(100);
    expect(new Set(rows.map((x) => x.split("|")[0]))).toEqual(new Set(["column", "constraint", "index", "rls"]));
    expect(rows).toContain("column|tournament_join_requests|user_id|uuid");
  });
});
