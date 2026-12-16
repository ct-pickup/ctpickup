import * as Sentry from "@sentry/nextjs";
import { NextResponse } from "next/server";
import { requireAdminBearer } from "@/lib/admin/requireAdmin";
import { getSupabaseAdmin } from "@/lib/server/runtimeClients";

import { ADMIN_SET_VERIFICATION_ACTION } from "@/lib/ratings/eligibility";

const VALID_TIERS = ["bronze", "silver", "gold", "platinum", "diamond"];
const VALID_VERIF = ["self", "document", "vouched"];

const TIER_SCORE: Record<string, number> = {
  bronze: 30, silver: 50, gold: 65, platinum: 82, diamond: 93,
};

function writeFailed(phase: string, err: unknown) {
  Sentry.captureException(err);
  console.error(`[admin/tier POST] ${phase}`, err);
  return NextResponse.json({ error: "Internal server error" }, { status: 500 });
}

export async function POST(req: Request) {
  const guard = await requireAdminBearer(req);
  if (!guard.ok) return guard.response;

  const admin = getSupabaseAdmin();
  const { user_id, tier, verification } = await req.json() as {
    user_id: string;
    tier?: string;
    verification?: string;
  };

  if (!user_id) return NextResponse.json({ error: "user_id required" }, { status: 400 });
  if (tier && !VALID_TIERS.includes(tier)) return NextResponse.json({ error: "Invalid tier" }, { status: 400 });
  if (verification && !VALID_VERIF.includes(verification)) return NextResponse.json({ error: "Invalid verification" }, { status: 400 });

  // The value before, for the history line (only needed when verification is being set).
  let oldVerification: string | null = null;
  if (verification) {
    const cur = await admin.from("player_ratings").select("verification").eq("user_id", user_id).maybeSingle();
    oldVerification = cur.error ? null : ((cur.data as { verification?: string | null } | null)?.verification ?? "self");
  }

  const now = new Date().toISOString();
  const ratingUpdate: Record<string, unknown> = { user_id, updated_at: now };
  if (tier) ratingUpdate.score = TIER_SCORE[tier];
  if (verification) ratingUpdate.verification = verification;

  const rating = await admin.from("player_ratings").upsert(ratingUpdate, { onConflict: "user_id" });
  if (rating.error) return writeFailed("player_ratings upsert", rating.error);

  if (verification) {
    const prof = await admin.from("profiles").update({ verification_level: verification }).eq("id", user_id);
    if (prof.error) return writeFailed("profiles update", prof.error);
  }

  if (verification) {
    // One history line for every verification change, whoever made it (web Ratings page or mobile Tier management).
    // The change itself has already happened, so a failed line never turns the answer into an error: the response says so instead.
    const audit = await admin.from("admin_audit_log").insert({
      actor_id: guard.userId,
      action: ADMIN_SET_VERIFICATION_ACTION,
      detail: { user_id, old_verification: oldVerification, new_verification: verification, at: now },
    });
    if (audit.error) {
      Sentry.captureException(audit.error);
      return NextResponse.json({ ok: true, audit: false });
    }
  }

  return NextResponse.json({ ok: true });
}
