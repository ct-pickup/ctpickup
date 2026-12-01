import { NextResponse } from "next/server";
import { loadCalendarWeek } from "@/lib/home/calendarWeek";
import { parseHubRegion } from "@/lib/pickup/hubRegions";
import { getSupabaseAdmin, getSupabaseAnon } from "@/lib/server/runtimeClients";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET ?from=YYYY-MM-DD&to=YYYY-MM-DD&region=CT: the Home calendar's whole visible week in one response. Signed in players only.
 * The answer is allow-listed in lib/home/calendarWeek.ts and is never cached by a shared cache.
 */
export async function GET(req: Request) {
  const auth = req.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { data: authData, error: uErr } = await getSupabaseAnon().auth.getUser(token);
  const user = authData?.user;
  if (uErr || !user) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const url = new URL(req.url);
  const hubRegion = parseHubRegion(url.searchParams.get("region"));
  if (!hubRegion) return NextResponse.json({ error: "region is required (NY, CT, NJ, MD)" }, { status: 400 });

  try {
    const admin = getSupabaseAdmin();
    const prof = await admin.from("profiles").select("approved,is_admin").eq("id", user.id).maybeSingle();
    const approved = prof.data?.approved === true || prof.data?.is_admin === true;
    const r = await loadCalendarWeek(admin, {
      userId: user.id,
      token,
      hubRegion,
      from: url.searchParams.get("from") ?? "",
      to: url.searchParams.get("to") ?? "",
      approved,
    });
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
    return NextResponse.json(r.payload, { headers: { "Cache-Control": "private, no-store" } });
  } catch (err) {
    console.error("[api/home/calendar-week]", err);
    return NextResponse.json({ error: "Could not load the week." }, { status: 500 });
  }
}
