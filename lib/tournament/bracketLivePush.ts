import type { SupabaseClient } from "@supabase/supabase-js";
import { sendPushToUsers } from "@/lib/push/sendExpoPush";

/**
 * The "Bracket is live" notification: the captains and the players who accepted a place on one of `teamIds` (tournament_captains ids).
 * Used by Generate Groups and by the group schedule import (only when the admin asks for it). Test tournaments never push: sendPushToUsers
 * holds those back by the tournament id in the data. Returns how many people were addressed.
 */
export async function notifyBracketLive(admin: SupabaseClient, tournamentId: string, teamIds: readonly string[]): Promise<number> {
  if (!teamIds.length) return 0;
  const { data: capPush } = await admin.from("tournament_captains").select("user_id").eq("tournament_id", tournamentId).in("id", [...teamIds]);
  // The captains and the players who accepted a place on a drawn team.
  const rosterPush = await admin
    .from("tournament_roster")
    .select("user_id")
    .eq("tournament_id", tournamentId)
    .eq("status", "accepted")
    .in("captain_id", [...teamIds]);
  const ids = [
    ...new Set(
      [...(capPush || []), ...(rosterPush.error ? [] : (rosterPush.data ?? []))]
        .map((r: { user_id: string | null }) => r.user_id)
        .filter((x): x is string => typeof x === "string" && x.length > 0),
    ),
  ];
  if (ids.length) {
    await sendPushToUsers(admin, ids, {
      title: "Bracket is live",
      body: "Group stage matches are published. Open Tournaments → View bracket.",
      data: { kind: "tournament_bracket_generated", tournament_id: tournamentId },
    });
  }
  return ids.length;
}
