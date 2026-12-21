import { describe, expect, it } from "vitest";
import { deriveReportToken, hashReportToken, looksLikeReportToken, reportLinkSecret } from "@/lib/tournament/reportToken";

describe("team report tokens", () => {
  const secret = "s3cret";
  it("is 43 URL-safe characters and the same every time for the same team and version", () => {
    const t = deriveReportToken(secret, "team-1", 1);
    expect(looksLikeReportToken(t)).toBe(true);
    expect(t).toBe(deriveReportToken(secret, "team-1", 1));
  });
  it("differs by team, by version (a new link kills the old one) and by secret", () => {
    const base = deriveReportToken(secret, "team-1", 1);
    expect(deriveReportToken(secret, "team-2", 1)).not.toBe(base);
    expect(deriveReportToken(secret, "team-1", 2)).not.toBe(base);
    expect(deriveReportToken("other", "team-1", 1)).not.toBe(base);
  });
  it("stores a hash that is not the token and not reversible by eye", () => {
    const t = deriveReportToken(secret, "team-1", 1);
    const h = hashReportToken(t);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain(t);
    expect(hashReportToken(t)).toBe(h);
  });
  it("rejects anything not shaped like a token before it can reach the database", () => {
    for (const bad of ["", "short", "x".repeat(42), "x".repeat(44), `${"a".repeat(42)}!`, "a".repeat(40) + "/..", null, undefined, 5]) expect(looksLikeReportToken(bad)).toBe(false);
  });
  it("uses its own secret when set, else the service key, else nothing", () => {
    expect(reportLinkSecret({ TEAM_REPORT_LINK_SECRET: " mine ", SUPABASE_SERVICE_ROLE_KEY: "svc" })).toBe("mine");
    expect(reportLinkSecret({ SUPABASE_SERVICE_ROLE_KEY: "svc" })).toBe("report-link:svc");
    expect(reportLinkSecret({})).toBeNull();
  });
});
