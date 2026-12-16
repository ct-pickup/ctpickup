import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAdminUserIds } from "@/lib/push/adminUserIds";
import { sendPushToUsers } from "@/lib/push/sendExpoPush";
import { PAID_OR_READY_CAPTAIN_STATUSES } from "@/lib/tournament/outdoorTournamentConstants";
import { isTestTournamentSlug } from "@/lib/tournament/testTournament";

/**
 * How many teams a tournament can take, and what happens at the limit. The limit is tournaments.max_teams (8 to 16). A tournament with
 * no usable max (empty or 0) has no limit, as before.
 *
 * A team that would be the one over the limit is REFUSED where we can still say no (starting a checkout, Mark paid). A card payment that
 * already went through cannot be refused, so the webhook flags it for the admin instead (an audit line and a push), and Generate Groups
 * refuses to draw until the extra team is dealt with.
 */
export type Capacity = { paid: number; max: number | null; full: boolean };

export async function loadCapacity(admin: SupabaseClient, tournamentId: string): Promise<{ ok: true; capacity: Capacity; slug: string | null } | { ok: false; error: string }> {
  const t = await admin.from("tournaments").select("max_teams,slug").eq("id", tournamentId).maybeSingle();
  if (t.error) return { ok: false, error: t.error.message };
  const row = (t.data ?? {}) as { max_teams?: unknown; slug?: string | null };
  const maxRaw = Number(row.max_teams);
  const max = Number.isFinite(maxRaw) && maxRaw > 0 ? maxRaw : null;
  const caps = await admin.from("tournament_captains").select("id").eq("tournament_id", tournamentId).in("status", [...PAID_OR_READY_CAPTAIN_STATUSES]);
  if (caps.error) return { ok: false, error: caps.error.message };
  const paid = (caps.data ?? []).length;
  return { ok: true, capacity: { paid, max, full: max != null && paid >= max }, slug: row.slug ?? null };
}

/** Called after a payment lands. When there are now more paid teams than places, tell the admins once per extra team (and leave a record). */
export async function flagOverCapacity(admin: SupabaseClient, tournamentId: string, captainId: string): Promise<boolean> {
  try {
    const c = await loadCapacity(admin, tournamentId);
    if (!c.ok || c.capacity.max == null || c.capacity.paid <= c.capacity.max) return false;
    await admin.from("admin_audit_log").insert({
      actor_id: null,
      action: "tournament_over_capacity",
      detail: { tournament_id: tournamentId, captain_id: captainId, paid_teams: c.capacity.paid, max_teams: c.capacity.max },
    });
    if (!isTestTournamentSlug(c.slug)) {
      const ids = await fetchAdminUserIds(admin);
      if (!("error" in ids) && ids.ids.length) {
        await sendPushToUsers(admin, ids.ids, {
          title: "Tournament is over its team limit",
          body: `${c.capacity.paid} teams have paid but the limit is ${c.capacity.max}. Refund the extra team or raise the limit before drawing the groups.`,
          data: { kind: "tournament_over_capacity", tournament_id: tournamentId },
        });
      }
    }
    return true;
  } catch {
    return false;
  }
}
