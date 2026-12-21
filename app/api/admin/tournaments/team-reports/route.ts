import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { acceptReport, ensureLinks, listAttention, regenerateLink } from "@/lib/tournament/teamReports";

export const dynamic = "force-dynamic";

/**
 * The organizer's side of the team score reports (admin only, checked here on the server every time):
 *   GET  ?tournament_id=   the matches that need a decision: scores that differ, agreed scores that did not save, one-sided reports
 *   POST action ensure_links      make sure every approved team has a link, and return them all (the organizer copies or prints them)
 *        action regenerate_link   a new link for one team; the old one stops working
 *        action accept_report     one tap: make one team's report the official score (same save as the scoring page)
 * Entering your own score for a match is the existing scoring page; admin edits always win over anything a team sent.
 */

const bearer = (req: Request) => {
  const auth = req.headers.get("authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
};

async function adminOnly(req: Request) {
  const admin = getSupabaseAdmin();
  const token = bearer(req);
  if (!token) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) } as const;
  const u = await admin.auth.getUser(token);
  if (!u.data.user) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) } as const;
  const prof = await admin.from("profiles").select("is_admin").eq("id", u.data.user.id).maybeSingle();
  if (!prof.data?.is_admin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) } as const;
  return { admin, userId: u.data.user.id } as const;
}

export async function GET(req: Request) {
  try {
    const a = await adminOnly(req);
    if ("error" in a) return a.error;
    const tournamentId = new URL(req.url).searchParams.get("tournament_id");
    if (!tournamentId) return NextResponse.json({ error: "tournament_id required" }, { status: 400 });
    const r = await listAttention(a.admin, tournamentId);
    if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status });
    return NextResponse.json({ ok: true, attention: r.items });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Server error" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const a = await adminOnly(req);
    if ("error" in a) return a.error;
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    const action = String(body?.action ?? "");
    const tournamentId = String(body?.tournament_id ?? "");
    if (!tournamentId) return NextResponse.json({ error: "tournament_id required" }, { status: 400 });

    if (action === "ensure_links") {
      const r = await ensureLinks(a.admin, tournamentId);
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status });
      return NextResponse.json({ ok: true, links: r.links });
    }
    if (action === "regenerate_link") {
      const captainId = String(body?.captain_id ?? "");
      if (!captainId) return NextResponse.json({ error: "captain_id required" }, { status: 400 });
      const r = await regenerateLink(a.admin, tournamentId, captainId, a.userId);
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status });
      return NextResponse.json({ ok: true, link: r.link });
    }
    if (action === "accept_report") {
      const matchId = String(body?.match_id ?? "");
      const captainId = String(body?.captain_id ?? "");
      if (!matchId || !captainId) return NextResponse.json({ error: "match_id and captain_id required" }, { status: 400 });
      const r = await acceptReport(a.admin, { tournamentId, matchId, captainId, actorId: a.userId });
      if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status });
      return NextResponse.json({ ok: true, rating: r.rating });
    }
    return NextResponse.json({ error: "Unknown action" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : "Server error" }, { status: 500 });
  }
}
