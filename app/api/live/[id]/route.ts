import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { loadLiveBoard } from "@/lib/tournament/liveBoard";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The public live board for one tournament, read by /live/<id>. No login: the tournament id (a random UUID) is the link. Read-only, and
 * the payload is an allow-list (lib/tournament/liveBoard.ts), so no roster, rating, contact or payment field can reach it. Cached for a
 * few seconds at the edge so a whole crowd refreshing does not become a crowd of database reads.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!UUID.test(id)) return NextResponse.json({ error: "This tournament is not available." }, { status: 404 });

  let admin;
  try {
    admin = getSupabaseAdmin();
  } catch {
    return NextResponse.json({ error: "The live page is not available right now." }, { status: 503 });
  }

  try {
    const loaded = await loadLiveBoard(admin, id);
    if (!loaded.ok) {
      if (loaded.notFound) return NextResponse.json({ error: loaded.error }, { status: 404 });
      return NextResponse.json({ error: "Could not load the live page. Try again in a moment." }, { status: 500 });
    }
    return NextResponse.json(loaded.board, {
      headers: {
        "Cache-Control": "public, s-maxage=5, stale-while-revalidate=10",
        "X-Robots-Tag": "noindex, nofollow",
      },
    });
  } catch (err) {
    console.error("[api/live]", err);
    return NextResponse.json({ error: "Could not load the live page. Try again in a moment." }, { status: 500 });
  }
}
