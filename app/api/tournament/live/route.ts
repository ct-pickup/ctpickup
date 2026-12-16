import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { loadLivePage } from "@/lib/tournament/livePage";
import { viewerIsAdmin } from "@/lib/tournament/viewerIsAdmin";

export const dynamic = "force-dynamic";

/**
 * What the public live page (/tournament/[slug]) asks for every 20 seconds. No sign-in needed. The answer is built by
 * lib/tournament/livePage.ts from an allow-list, so it holds team names, scores and "First L." names only.
 */
export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("slug") ?? "";
  let admin;
  try {
    admin = getSupabaseAdmin();
  } catch {
    return NextResponse.json({ state: "unavailable" }, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  const result = await loadLivePage(admin, slug, { isAdmin: await viewerIsAdmin() });
  return NextResponse.json(result, { status: result.state === "not_found" ? 404 : 200, headers: { "Cache-Control": "no-store" } });
}
