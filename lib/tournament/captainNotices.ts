import type { SupabaseClient } from "@supabase/supabase-js";
import { sendPushToUsers } from "@/lib/push/sendExpoPush";
import { loadPaymentConfig } from "@/lib/tournament/paymentConfig";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";

/**
 * The three short pushes a captain gets about their own claim: approved, not approved, payment marked as not received.
 * Plain words, no amounts, no staff names. Never sent for a test- tournament.
 *
 * Released app versions already know the push kind "tournament_join_decision": tapping it opens the Tournaments tab, which is where the
 * captain needs to go. So these reuse that kind and say what happened in `claim`, which older apps ignore.
 */
export type CaptainNotice = "approved" | "rejected" | "payment_undone";

export function captainNoticeText(notice: CaptainNotice, manualPayment: boolean): { title: string; body: string } {
  switch (notice) {
    case "approved":
      return {
        title: "Team claim approved",
        body: manualPayment
          ? "Staff approved your team claim. Open the Tournaments tab to see how to pay."
          : "Staff approved your team claim. Open the Tournaments tab to pay your captain fee.",
      };
    case "rejected":
      return {
        title: "Team claim not approved",
        body: "Staff couldn't approve your team claim this time. You haven't been charged. You can send a new claim or ask staff why.",
      };
    case "payment_undone":
      return {
        title: "Payment marked as not received",
        body: "Staff marked your team's payment as not received. Open the Tournaments tab to see how to pay, or ask staff if this looks wrong.",
      };
  }
}

export async function sendCaptainNotice(
  admin: SupabaseClient,
  input: { notice: CaptainNotice; userId: string | null | undefined; tournamentId: string; captainId: string; slug: string | null | undefined },
): Promise<boolean> {
  if (!input.userId) return false;
  if (isTestTournamentSlug(input.slug)) return false;
  const cfg = await loadPaymentConfig(admin, input.tournamentId);
  const manual = cfg.ok && cfg.mode === "manual";
  const { title, body } = captainNoticeText(input.notice, manual);
  await sendPushToUsers(admin, [String(input.userId)], {
    title,
    body,
    data: {
      kind: "tournament_join_decision",
      claim: input.notice,
      approved: input.notice === "approved",
      captain_id: input.captainId,
      tournament_id: input.tournamentId,
    },
  });
  return true;
}
