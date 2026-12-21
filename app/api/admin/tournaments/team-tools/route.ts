import { revalidatePath } from "next/cache";
import { NextResponse } from "next/server";
import { requireAdminBearer } from "@/lib/admin/requireAdmin";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";
import { applyPasteRoster, previewPasteRoster } from "@/lib/tournament/pasteRosterServer";
import { addPlayerToTeam, addTeamForCaptain, loadTeamsPanel, removePlayerFromTeam, searchPlayers } from "@/lib/tournament/adminTeamRoster";

export const runtime = "nodejs";

/**
 * Admin-only team tools for /admin/tournament.
 *   GET  ?tournament_id=...            the teams and rosters ("First L." names only)
 *   GET  ?tournament_id=...&q=sam      find players by name or username
 *   POST { action: "add_team" | "add_player" | "remove_player" | "paste_roster_preview" | "paste_roster_apply", ... }
 * Errors are plain sentences in `error`. A `code` is included for the page, never shown to the admin.
 */

export async function GET(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;
  const admin = getSupabaseAdmin();
  const url = new URL(req.url);
  const tournamentId = String(url.searchParams.get("tournament_id") || "").trim();
  if (!tournamentId) return NextResponse.json({ error: "Choose a tournament." }, { status: 400 });

  const q = url.searchParams.get("q");
  if (q !== null) {
    const r = await searchPlayers(admin, { q, tournamentId });
    if ("error" in r) return NextResponse.json({ error: r.error }, { status: 500 });
    return NextResponse.json(r, { headers: { "Cache-Control": "no-store" } });
  }
  const r = await loadTeamsPanel(admin, tournamentId);
  if ("error" in r) return NextResponse.json({ error: r.error }, { status: 500 });
  return NextResponse.json(r, { headers: { "Cache-Control": "no-store" } });
}

export async function POST(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;
  const admin = getSupabaseAdmin();
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return NextResponse.json({ error: "That request was not understood." }, { status: 400 });
  const action = String(body.action ?? "").trim();
  const s = (k: string) => String(body[k] ?? "").trim();

  let r;
  if (action === "add_team") {
    r = await addTeamForCaptain(admin, { actorId: guard.userId, tournamentId: s("tournament_id"), userId: s("user_id"), teamName: body.team_name, captainName: body.captain_name, expectedPlayers: body.expected_players });
  } else if (action === "add_player") {
    r = await addPlayerToTeam(admin, { actorId: guard.userId, captainId: s("captain_id"), userId: s("user_id") });
  } else if (action === "remove_player") {
    r = await removePlayerFromTeam(admin, { actorId: guard.userId, captainId: s("captain_id"), userId: s("user_id") });
  } else if (action === "paste_roster_preview") {
    r = await previewPasteRoster(admin, { actorId: guard.userId, tournamentId: s("tournament_id"), text: body.text, picks: body.picks });
  } else if (action === "paste_roster_apply") {
    r = await applyPasteRoster(admin, { actorId: guard.userId, tournamentId: s("tournament_id"), text: body.text, picks: body.picks });
  } else {
    return NextResponse.json({ error: "That action is not known." }, { status: 400 });
  }
  if (!r.ok) return NextResponse.json({ error: r.error, code: r.code }, { status: r.status });
  if (action !== "paste_roster_preview") revalidatePath("/admin/tournament");
  return NextResponse.json({ ok: true, ...r.data }, { headers: { "Cache-Control": "no-store" } });
}
