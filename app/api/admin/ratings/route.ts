import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { requireAdminBearer } from "@/lib/admin/requireAdmin";
import { loadAllPlayers, parseOffset } from "@/lib/ratings/allPlayers";
import { loadBoard, loadTournamentChoices, setPlayerRating } from "@/lib/ratings/adminSetRating";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";

export const runtime = "nodejs";

/**
 * Admin only: rate players by hand for a tournament.
 *   GET                       the tournaments, newest first, and the default one
 *   GET ?tournament_id=       the players on approved or paid teams with their displayed stars, and each team's average
 *   GET ?scope=all&q=&unrated=1&approved=1&offset=   any player by name or username (full name and stars only; admin only), 25 per page
 *   POST { user_id, rating }  set one player's displayed rating (stars, 0.5 to 5.0)
 * Responses carry displayed stars only, never a raw score. No other route reads or writes this.
 */
export async function GET(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;
  try {
    const admin = getSupabaseAdmin();
    const params = new URL(req.url).searchParams;
    if (params.get("scope") === "all") {
      const page = await loadAllPlayers(admin, { q: params.get("q") ?? "", unratedOnly: params.get("unrated") === "1", approvedOnly: params.get("approved") === "1", offset: parseOffset(params.get("offset")) });
      if ("error" in page) return NextResponse.json({ error: page.error }, { status: 500 });
      return NextResponse.json(page);
    }
    const tid = params.get("tournament_id");
    if (!tid) {
      const t = await loadTournamentChoices(admin);
      if ("error" in t) return NextResponse.json({ error: t.error }, { status: 500 });
      return NextResponse.json(t);
    }
    const board = await loadBoard(admin, tid);
    if ("error" in board) return NextResponse.json({ error: board.error }, { status: 500 });
    return NextResponse.json(board);
  } catch (err) {
    Sentry.captureException(err);
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;
  try {
    const body = (await req.json().catch(() => ({}))) as { user_id?: unknown; rating?: unknown; tournament_id?: unknown; known_elite?: unknown };
    const result = await setPlayerRating(getSupabaseAdmin(), {
      adminId: guard.userId,
      userId: typeof body.user_id === "string" ? body.user_id : "",
      rating: body.rating,
      tournamentId: typeof body.tournament_id === "string" ? body.tournament_id : null,
      knownElite: body.known_elite === true,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, changed: result.changed, previous: result.previous, rating: result.rating, note: result.note, reliability_raised: result.reliability_raised });
  } catch (err) {
    Sentry.captureException(err);
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}
