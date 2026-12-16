import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const QUERY = read("scripts/tournament-schema/tournament_schema_drift.sql");
const RULES = read("scripts/tournament-schema/roster_tables_rules.sql");

function walk(dir: string, out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (["node_modules", ".next", "__tests__", ".expo", "assets"].includes(n)) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(n)) out.push(p);
  }
  return out;
}

describe("the schema drift query is built from the code and is current", () => {
  it("the committed file is exactly what the generator writes from today's code", () => {
    // exits non-zero (and throws here) when the file is out of date
    const out = execFileSync("node", ["scripts/tournament-schema/generate-drift-query.mjs", "--check"], { cwd: new URL("../../", import.meta.url), encoding: "utf8" });
    expect(out).toContain("is current");
  });

  it("checks every table you named, and every tournament table the code reaches with .from()", () => {
    for (const t of ["tournaments", "tournament_captains", "tournament_roster", "tournament_join_requests", "tournament_roster_prelim", "tournament_matches", "tournament_groups", "tournament_group_members", "tournament_match_runs", "tournament_rating_days", "tournament_match_rating"]) {
      expect(QUERY, t).toContain(`('${t}',`);
    }
    const root = new URL("../../", import.meta.url).pathname;
    const used = new Set<string>();
    for (const d of ["app", "lib", "shared", "mobile"]) {
      for (const f of walk(join(root, d))) {
        for (const m of readFileSync(f, "utf8").matchAll(/\.from\(\s*["'](tournaments?|tournament_[a-z_]+|tourney_[a-z_]+)["']\s*\)/g)) used.add(m[1]!);
      }
    }
    used.delete("tournament_registrations"); // the separate esports product
    for (const t of used) expect(QUERY, `${t} is used in the code but not checked`).toContain(`('${t}',`);
  });

  it("includes the column that broke Request to join, and the production names of the roster tables' columns", () => {
    expect(QUERY).toContain("('tournament_join_requests', 'requester_user_id'");
    expect(QUERY).toContain("('tournament_roster', 'invited_at'");
    expect(QUERY).toContain("('tournament_roster_prelim', 'instagram'");
    expect(QUERY).toContain("('tournament_captains', 'payment_method'");
    expect(QUERY).toContain("('tournament_group_members', 'draw_avg'");
    expect(QUERY).toContain("'tournament_sync_match'");
  });

  it("returns only what is missing: its shape is 'missing ...' rows and nothing else", () => {
    expect(QUERY).toContain("select 'missing table' as problem");
    expect(QUERY).toContain("select 'missing column'");
    expect(QUERY).toContain("select 'missing relationship (foreign key)'");
    expect(QUERY).toContain("select 'missing function'");
    expect(QUERY.trimEnd().endsWith("order by 1, 2, 3;")).toBe(true);
  });

  it("both queries only read: no write, no schema change, no function call that changes anything", () => {
    for (const sql of [QUERY, RULES]) {
      const code = sql.replace(/--.*$/gm, "").toLowerCase();
      expect(code).not.toMatch(/\b(insert|update|delete|alter|drop|create|truncate|grant|revoke|notify|vacuum|copy|call|do)\b\s/);
      expect(code).toMatch(/^\s*(with|select)\b/);
    }
  });

  it("the rules query covers constraints, row level security, policies and triggers of exactly the three tables, labeled, under 100 rows", () => {
    for (const k of ["'column'", "'constraint'", "'index'", "'rls'", "'policy'", "'trigger'"]) expect(RULES).toContain(k);
    for (const t of ["tournament_roster", "tournament_join_requests", "tournament_roster_prelim"]) expect(RULES).toContain(`'${t}'`);
    expect(RULES).toContain("limit 99");
    expect(RULES.match(/pg_get_constraintdef/g)?.length).toBe(1);
    expect(RULES).toContain("pg_policies");
    expect(RULES).toContain("pg_get_triggerdef");
  });
});
