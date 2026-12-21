import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { checkRateLimit, isRateLimited, requestIp } from "@/lib/server/rateLimit";
import { checkPersistentRateLimit } from "@/lib/server/persistentRateLimit";
import { loadTeamView, resolveTeam, submitReport } from "@/lib/tournament/teamReports";

export const dynamic = "force-dynamic";

/**
 * A team's private report link, /report/<token>. No login: the token IS the key, and it only opens that one team's group matches.
 *   GET   what the team may see (its own roster names, its group matches and the opponents' team names, nothing else)
 *   POST  the team's report for one match; sending the same report again, or an older one late, is safe
 * Every failure of a link, whatever the reason, is the same 404, so a guess teaches nothing. Wrong guesses are limited per address.
 */

const HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const json = (body: unknown, status = 200, extra: Record<string, string> = {}) => NextResponse.json(body, { status, headers: { ...HEADERS, ...extra } });

const BAD_GUESSES = { limit: 20, windowMs: 10 * 60_000 };

async function gate(req: Request, token: string, kind: "read" | "write") {
  const ip = requestIp(req);
  const badKey = `report-bad:${ip}`;
  if (isRateLimited(badKey, BAD_GUESSES.limit)) return json({ error: "Too many tries. Wait a few minutes.", code: "slow_down" }, 429, { "Retry-After": "600" });

  // A venue's Wi-Fi puts many phones behind one address, so the per-address limits are generous; the per-link ones are what stop a loop.
  const perIp = checkRateLimit({ key: `report-${kind}:ip:${ip}`, limit: kind === "read" ? 300 : 120, windowMs: 60_000 });
  if (!perIp.ok) return json({ error: "Too many requests. Wait a moment.", code: "slow_down" }, 429, { "Retry-After": String(perIp.retryAfterSeconds) });
  // One link can't be hammered from many addresses either (a team has a handful of phones, not hundreds of taps a minute).
  const perToken = checkRateLimit({ key: `report-${kind}:tok:${token.slice(0, 16)}`, limit: kind === "read" ? 120 : 60, windowMs: 60_000 });
  if (!perToken.ok) return json({ error: "Too many requests. Wait a moment.", code: "slow_down" }, 429, { "Retry-After": String(perToken.retryAfterSeconds) });
  const shared = await checkPersistentRateLimit({ route: `report-${kind}`, ip, limit: kind === "read" ? 600 : 300, windowSeconds: 60 });
  if (!shared.ok) return json({ error: "Too many requests. Wait a moment.", code: "slow_down" }, 429, { "Retry-After": String(shared.retryAfterSeconds) });
  return null;
}

async function open(req: Request, token: string, kind: "read" | "write") {
  const blocked = await gate(req, token, kind);
  if (blocked) return { blocked } as const;
  const admin = getSupabaseAdmin();
  const found = await resolveTeam(admin, token);
  if (!found.ok) {
    if (found.code === "invalid_link") checkRateLimit({ key: `report-bad:${requestIp(req)}`, limit: BAD_GUESSES.limit, windowMs: BAD_GUESSES.windowMs });
    return { blocked: json({ error: found.error, code: found.code }, found.status) } as const;
  }
  return { admin, team: found.team } as const;
}

export async function GET(req: Request, ctx: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await ctx.params;
    const o = await open(req, token, "read");
    if ("blocked" in o) return o.blocked;
    const view = await loadTeamView(o.admin, o.team);
    if (!view.ok) return json({ error: view.error, code: view.code }, view.status);
    return json({ ok: true, ...view.view });
  } catch (e) {
    console.error("[report] get failed", e instanceof Error ? e.message : String(e));
    return json({ error: "Something went wrong. Try again in a moment.", code: "server_error" }, 500);
  }
}

export async function POST(req: Request, ctx: { params: Promise<{ token: string }> }) {
  try {
    const { token } = await ctx.params;
    const o = await open(req, token, "write");
    if ("blocked" in o) return o.blocked;
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return json({ error: "That was not understood. Try again.", code: "bad_request" }, 400);
    const done = await submitReport(o.admin, o.team, body);
    if (!done.ok) return json({ error: done.error, code: done.code, ...(done.official ? { official: done.official } : {}) }, done.status);
    return json({ ok: true, status: done.status, stale: done.stale, official: done.official });
  } catch (e) {
    console.error("[report] post failed", e instanceof Error ? e.message : String(e));
    return json({ error: "Something went wrong. Try again in a moment.", code: "server_error" }, 500);
  }
}
