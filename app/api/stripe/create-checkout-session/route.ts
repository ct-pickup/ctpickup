import { NextResponse } from "next/server";
import { tournamentError } from "@/lib/tournament/errorMessages";
import { loadCapacity } from "@/lib/tournament/capacity";
import type { SupabaseClient } from "@supabase/supabase-js";
import { requestSiteUrlFromRequest } from "@/lib/requestSiteUrl";
import { userHasAcceptedCurrentWaiver } from "@/lib/waiver/checkWaiverAccepted";
import { paymentIntentIdFromCheckoutSession } from "@/lib/payments/stripeSessionIds";
import { recordPlatformCheckoutStarted } from "@/lib/payments/recordCheckoutStarted";
import { IN_PERSON_TOURNAMENT_CAPTAIN_STRIPE_DESCRIPTION } from "@/lib/fees/refundPolicyCopy";
import {
  getStripeTournament,
  getSupabaseAdmin,
  getSupabaseAnon,
} from "@/lib/server/runtimeClients";
import { captainEntryCents, chargedPlayers, checkoutProductName } from "@/shared/tournamentPrice";
import { PAYMENTS_OUTSIDE_APP_ERROR, PAYMENTS_OUTSIDE_APP_MESSAGE, loadPaymentConfig } from "@/lib/tournament/paymentConfig";
import { isPaidOrReadyCaptainStatus } from "@/lib/tournament/outdoorTournamentConstants";

export const runtime = "nodejs";

async function expireIfOverdue(captain: any, admin: SupabaseClient) {
  if (captain.status !== "payment_pending") return captain;
  if (!captain.payment_due_at) return captain;
  if (new Date(captain.payment_due_at).getTime() > Date.now()) return captain;

  await admin.from("tournament_captains").update({ status: "released_expired" }).eq("id", captain.id);

  return { ...captain, status: "released_expired" };
}

/**
 * True when this captain already has a Stripe Checkout session that is still open (a pending payment row whose session Stripe still
 * calls "open"). If Stripe cannot be asked, the answer is "yes": never risk a second charge on a guess.
 */
async function hasLiveCheckoutSession(admin: SupabaseClient, stripe: ReturnType<typeof getStripeTournament>, captainId: string): Promise<boolean> {
  const { data, error } = await admin.from("tournament_payments").select("stripe_session_id").eq("captain_id", captainId).eq("status", "pending");
  if (error) return true;
  for (const row of (data ?? []) as { stripe_session_id?: string | null }[]) {
    const id = row.stripe_session_id;
    if (!id) continue;
    try {
      const sess = await stripe.checkout.sessions.retrieve(id);
      if (sess.status === "open") return true;
    } catch {
      return true;
    }
  }
  return false;
}

export async function POST(req: Request) {
  try {
    const stripe = getStripeTournament();
    const admin = getSupabaseAdmin();
    const anon = getSupabaseAnon();

    const token = req.headers.get("authorization")?.replace("Bearer ", "") || "";
    if (!token) return NextResponse.json({ error: "missing_auth" }, { status: 401 });

    const { data: u, error: uErr } = await anon.auth.getUser(token);
    if (uErr || !u?.user) return NextResponse.json({ error: "invalid_auth" }, { status: 401 });

    const waiverOk = await userHasAcceptedCurrentWaiver(u.user.id);
    if (!waiverOk) {
      return NextResponse.json({ error: "waiver_required" }, { status: 403 });
    }

    const { data: capRows, error: capListErr } = await admin
      .from("tournament_captains")
      .select("*, tournaments(id,is_active,title,entry_fee_cents)")
      .eq("user_id", u.user.id);

    if (capListErr) return NextResponse.json({ error: capListErr.message }, { status: 500 });

    const row = (capRows || []).find((r: { tournaments?: unknown }) => {
      const raw = r.tournaments as unknown;
      const tdata = (Array.isArray(raw) ? raw[0] : raw) as { is_active?: boolean } | null | undefined;
      return !!tdata?.is_active;
    });
    if (!row) return NextResponse.json({ error: "no_captain_claim" }, { status: 409 });

    const rawT = row.tournaments as unknown;
    const t = (Array.isArray(rawT) ? rawT[0] : rawT) as {
      id: string;
      is_active: boolean;
      title: string | null;
      entry_fee_cents?: number;
    };
    // A tournament whose payments are handled outside the app never starts a checkout, whatever the captain's app shows. Checked first,
    // before the captain's row is touched. A tournament that cannot be read is refused too: never start a charge we cannot vouch for.
    const payCfg = await loadPaymentConfig(admin, String(t.id));
    if (!payCfg.ok) return tournamentError("payment_mode_unavailable", 503);
    if (payCfg.mode === "manual") {
      return NextResponse.json({ error: PAYMENTS_OUTSIDE_APP_ERROR, message: PAYMENTS_OUTSIDE_APP_MESSAGE }, { status: 409 });
    }

    const captain = row as Record<string, unknown> & { id: string; status: string; captain_verified?: boolean };

    const cap = await expireIfOverdue(captain, admin);
    if (cap.status === "released_expired") {
      return tournamentError("claim_expired_reclaim", 409);
    }

    // A team that has already paid (or been confirmed) never starts a second checkout, and is never moved back to payment_pending.
    // This is checked before anything is written. The old app maps "already_confirmed" to "Your payment is already confirmed".
    if (isPaidOrReadyCaptainStatus(cap.status)) {
      return NextResponse.json({ error: "already_confirmed" }, { status: 409 });
    }

    if (!cap.captain_verified) {
      return NextResponse.json({ error: "captain_not_verified" }, { status: 409 });
    }

    // The last place cannot be paid for twice: once every place is taken, no further checkout starts (the 13th team of 12, for example).
    const room = await loadCapacity(admin, String(t.id));
    if (room.ok && room.capacity.full) return tournamentError("tournament_full", 409);

    // Once the groups are drawn, new payments are closed: a team paid after the draw would be in no group.
    const drawn = await admin.from("tournament_group_members").select("id").eq("tournament_id", String(t.id)).limit(1);
    if (!drawn.error && (drawn.data ?? []).length > 0) {
      return NextResponse.json(
        { error: "The groups have already been drawn, so payments are closed. Contact staff if you need help.", code: "groups_already_drawn" },
        { status: 409 },
      );
    }

    // A checkout that is still open is finished, not duplicated.
    if (await hasLiveCheckoutSession(admin, stripe, String(cap.id))) {
      return NextResponse.json(
        { error: "Your checkout is already open. Finish it, or wait a little and try again.", code: "checkout_already_started" },
        { status: 409 },
      );
    }

    const now = new Date();
    const due = new Date(now.getTime() + 36 * 60 * 60 * 1000);

    await admin
      .from("tournament_captains")
      .update({
        status: "payment_pending",
        payment_requested_at: now.toISOString(),
        payment_due_at: due.toISOString(),
      })
      .eq("id", cap.id);

    const origin = requestSiteUrlFromRequest(req);

    // The amount and the line item name come from the one shared price function, so every screen that shows this price shows this number.
    const expectedPlayers = (cap as { expected_players?: unknown }).expected_players;
    const rosterHeadcount = chargedPlayers(expectedPlayers);
    const feeCents = captainEntryCents(expectedPlayers);

    const sessionMetadata = {
      kind: "tournament" as const,
      tournament_id: String(t.id),
      captain_id: String(cap.id),
      user_id: String(u.user.id),
      players_count: String(rosterHeadcount),
    };

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: [
        {
          quantity: 1,
          price_data: {
            currency: "usd",
            unit_amount: feeCents,
            product_data: {
              name: checkoutProductName(expectedPlayers),
              description: IN_PERSON_TOURNAMENT_CAPTAIN_STRIPE_DESCRIPTION,
            },
          },
        },
      ],
      success_url: `${origin}/tournament?paid=1`,
      cancel_url: `${origin}/tournament?canceled=1`,
      customer_email: u.user.email || undefined,
      client_reference_id: cap.id,
      metadata: { ...sessionMetadata },
      payment_intent_data: {
        metadata: { ...sessionMetadata },
      },
    });

    console.log(
      JSON.stringify({
        stripe_checkout: true,
        flow: "tournament",
        checkout_session_id: session.id,
        captain_id: cap.id,
      }),
    );

    await admin.from("tournament_payments").insert({
      tournament_id: t.id,
      captain_id: cap.id,
      method: "stripe",
      amount_cents: feeCents,
      players_count: rosterHeadcount,
      stripe_session_id: session.id,
      status: "pending",
    });

    await recordPlatformCheckoutStarted(admin, {
      productType: "tournament",
      productEntityId: String(cap.id),
      userId: u.user.id,
      stripeCheckoutSessionId: session.id,
      stripePaymentIntentId: paymentIntentIdFromCheckoutSession(session),
      amountCents: feeCents,
      currency: "usd",
      title: `Tournament captain payment — ${String(t.title || "Tournament").trim() || "Tournament"}`,
      summary: null,
      metadata: {
        tournament_id: t.id,
        captain_id: cap.id,
        flow: "tournament_captain",
      },
    });

    return NextResponse.json({ url: session.url });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("stripe_create_checkout_session_error:", msg);
    return tournamentError("server_error", 500);
  }
}
