import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { requireAdminBearer } from "@/lib/admin/requireAdmin";
import { loadBoard, loadTournamentChoices, setPlayerRating } from "@/lib/ratings/adminSetRating";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";

export const runtime = "nodejs";

/**
 * Admin only: rate players by hand for a tournament.
 *   GET                       the tournaments, newest first, and the default one
 *   GET ?tournament_id=       the players on approved or paid teams with their displayed stars, and each team's average
 *   POST { user_id, rating }  set one player's displayed rating (stars, 0.5 to 5.0)
 * Responses carry displayed stars only, never a raw score. No other route reads or writes this.
 */
export async function GET(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;
  try {
    const admin = getSupabaseAdmin();
    const tid = new URL(req.url).searchParams.get("tournament_id");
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
    const body = (await req.json().catch(() => ({}))) as { user_id?: unknown; rating?: unknown; tournament_id?: unknown };
    const result = await setPlayerRating(getSupabaseAdmin(), {
      adminId: guard.userId,
      userId: typeof body.user_id === "string" ? body.user_id : "",
      rating: body.rating,
      tournamentId: typeof body.tournament_id === "string" ? body.tournament_id : null,
    });
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json({ ok: true, changed: result.changed, previous: result.previous, rating: result.rating, note: result.note });
  } catch (err) {
    Sentry.captureException(err);
    return NextResponse.json({ error: "Something went wrong. Try again." }, { status: 500 });
  }
}
