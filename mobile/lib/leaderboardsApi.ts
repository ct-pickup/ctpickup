import { siteOrigin } from "@/lib/env";

/**
 * The one place that calls GET /api/leaderboards, for the Players screen AND the quiet prefetch, so both ask for exactly the same thing:
 * same URL, same filters, same Authorization header. The prefetch never adds a field or a filter the screen would not.
 */
export async function fetchLeaderboardsJson(opts: { token: string | null; region: string; gender: string }): Promise<{ ok: boolean; status: number; json: unknown }> {
  const origin = siteOrigin();
  if (!origin) return { ok: false, status: 0, json: null };
  const u = new URL(`${origin}/api/leaderboards`);
  if (opts.region !== "ALL") u.searchParams.set("region", opts.region);
  if (opts.gender !== "all") u.searchParams.set("gender", opts.gender);
  const r = await fetch(u.toString(), {
    method: "GET",
    headers: { Accept: "application/json", ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}) },
    cache: "no-store",
  });
  const json = (await r.json().catch(() => null)) as unknown;
  return { ok: r.ok, status: r.status, json };
}
