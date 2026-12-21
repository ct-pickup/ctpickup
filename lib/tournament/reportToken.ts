import { createHash, createHmac } from "node:crypto";

/**
 * The private link a team uses to report its scores: /report/<token>. The token is 43 characters of URL-safe text (256 bits), so it cannot
 * be guessed. Only its SHA-256 hash is stored in the database. The token itself is rebuilt on the server from a secret, the team's id and
 * the link's version number, so the organizer can show or copy a link again without the database ever holding it, and "Make a new link"
 * (version + 1) kills the old one.
 *
 * The secret is TEAM_REPORT_LINK_SECRET when it is set; otherwise the server's own service key is used, so nothing has to be configured.
 * Changing the secret changes every link: set it once and leave it.
 */

const SHAPE = /^[A-Za-z0-9_-]{43}$/;

export function reportLinkSecret(env: Record<string, string | undefined> = process.env): string | null {
  const own = env.TEAM_REPORT_LINK_SECRET?.trim();
  if (own) return own;
  const fallback = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  return fallback ? `report-link:${fallback}` : null;
}

export function deriveReportToken(secret: string, captainId: string, version: number): string {
  return createHmac("sha256", secret).update(`${captainId}:${version}`).digest("base64url");
}

export function hashReportToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** True only for text shaped like a token, so a malformed guess never reaches the database. */
export function looksLikeReportToken(token: unknown): token is string {
  return typeof token === "string" && SHAPE.test(token);
}
