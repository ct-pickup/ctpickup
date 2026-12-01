import { NextResponse } from "next/server";
import { parseHubRegion } from "@/lib/pickup/hubRegions";
import { loadRegionRuns } from "@/lib/pickup/regionRunsList";
import {
  jsonConfigErrorResponse,
  jsonUnexpectedErrorResponse,
} from "@/lib/server/publicApiRouteErrors";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ROUTE = "pickup/region-runs";

function bearer(req: Request): string | null {
  const auth = req.headers.get("authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
}

/**
 * GET ?region=CT — primary hub runs for the selected state.
 * With auth + ZIP + max_drive_minutes (under 90): also include other hubs within drive time, sorted by distance.
 */
export async function GET(req: Request) {
  let admin;
  try {
    admin = getSupabaseAdmin();
  } catch (err) {
    return jsonConfigErrorResponse(ROUTE, "getSupabaseAdmin", err);
  }

  try {
    const url = new URL(req.url);
    const hubRegion = parseHubRegion(url.searchParams.get("region"));
    if (!hubRegion) {
      return NextResponse.json({ error: "region is required (NY, CT, NJ, MD)" }, { status: 400 });
    }

    const loaded = await loadRegionRuns(admin, hubRegion, bearer(req));
    if (!loaded.ok) return NextResponse.json({ error: "Could not load runs." }, { status: 500 });
    return NextResponse.json({ runs: loaded.runs, filter: loaded.filter });
  } catch (err) {
    return jsonUnexpectedErrorResponse(ROUTE, "GET", err);
  }
}
