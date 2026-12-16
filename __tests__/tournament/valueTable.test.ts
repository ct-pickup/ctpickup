import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const md = readFileSync(new URL("../../scripts/tournament-schema/tournament_value_table.md", import.meta.url), "utf8");
const QUERY = readFileSync(new URL("../../scripts/tournament-schema/tournament_value_rules.sql", import.meta.url), "utf8");
const rows = md.split("\n").filter((l) => /^\| `/.test(l)).map((l) => l.split("|").map((c) => c.trim()).filter(Boolean));

describe("the table of values the code writes is true to the code", () => {
  it("every row's file and line still contains the value it says", () => {
    expect(rows.length).toBeGreaterThan(35);
    for (const [table, column, value, where] of rows) {
      const [file, line] = where!.replace(/`/g, "").split(":");
      const text = readFileSync(new URL(`../../${file}`, import.meta.url), "utf8").split("\n")[Number(line) - 1] ?? "";
      const tokens = value!.split(/,| or | and /).map((t) => t.trim()).filter(Boolean);
      for (const t of tokens) {
        const bare = t === "next" || t === "null" ? t : t;
        expect(text.includes(bare), `${table}.${column}: "${bare}" not on ${file}:${line} (${text.trim()})`).toBe(true);
      }
    }
  });

  it("every status the code writes to tournament_captains is in the table, and so is the one production refuses today", () => {
    const written = rows.filter((r) => r[0] === "`tournament_captains`" && r[1] === "`status`").map((r) => r[2]);
    expect(new Set(written)).toEqual(new Set(["claim_rejected", "released_expired", "payment_pending", "payment_received", "claim_submitted"]));
    // the only value outside production's nine
    const production = new Set(["claim_submitted", "payment_pending", "payment_received", "roster_pending", "verification_in_progress", "flagged_for_review", "confirmed", "released_expired", "cancelled"]);
    expect([...new Set(written)].filter((s) => !production.has(s!))).toEqual(["claim_rejected"]);
  });

  it("the production query is read only, labeled, and capped under 100 rows", () => {
    const code = QUERY.replace(/--.*$/gm, "").toLowerCase();
    expect(code).not.toMatch(/\b(insert|update|delete|alter|drop|create|truncate|grant|revoke|notify|call|do)\b\s/);
    expect(code).toMatch(/^\s*select\b/);
    expect(QUERY).toContain("limit 99");
    for (const k of ["'check'", "'enum'", "'unique'", "'trigger'"]) expect(QUERY).toContain(k);
    for (const t of ["tournaments", "tournament_captains", "tournament_roster", "tournament_join_requests", "tournament_roster_prelim", "tournament_matches", "tournament_groups", "tournament_group_members", "tournament_match_runs", "tournament_rating_days", "tournament_match_rating", "tournament_payments"]) expect(QUERY).toContain(`'${t}'`);
    expect(QUERY).toContain("pg_get_constraintdef");
    expect(QUERY).toContain("pg_enum");
    expect(QUERY).toContain("indisunique");
    expect(QUERY).toContain("pg_get_triggerdef");
  });
});
