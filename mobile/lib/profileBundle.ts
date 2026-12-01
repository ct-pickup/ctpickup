import type { SupabaseClient } from "@supabase/supabase-js";

import type { PlayerOutcome } from "@/lib/pickup/resultOutcome";
import { fetchActionPhotoUrl } from "@/lib/photoUpload";
import { fetchMyBadges, type ProfileBadge } from "@/lib/playerBadges";
import { fetchMyRecord, winPercent } from "@/lib/playerRecord";
import { fetchPlayerCard, type PlayerCard } from "@/lib/starRatings";

/**
 * What the Profile tab shows, loaded in two halves exactly as the screen always did: the profile row (and avatar and action photo), and
 * the rating card, record and badges. The Profile screen and the quiet prefetch both call these, so the prefetch asks for the signed in
 * person's own rows and nothing else.
 */
export const PROFILE_SELECT =
  "first_name,last_name,username,primary_position,secondary_positions,playing_position,zip_code,nearest_venue,max_drive_minutes,verification_level";

export type ProfileStats = { games: number; winPct: number | null; potd: number; form: PlayerOutcome[] };

export type ProfileHalf<Row> = { profile: Row | null; avatarUrl: string | null; actionPhotoUrl: string | null; profileError: boolean };

export async function loadProfileHalf<Row>(supabase: SupabaseClient, uid: string): Promise<ProfileHalf<Row>> {
  const [profileRes, avatarRes, photo] = await Promise.all([
    supabase.from("profiles").select(PROFILE_SELECT).eq("id", uid).maybeSingle(),
    supabase.from("profiles").select("avatar_url").eq("id", uid).maybeSingle(),
    fetchActionPhotoUrl(supabase, uid),
  ]);
  return {
    profile: profileRes.error ? null : ((profileRes.data as Row | null) ?? null),
    profileError: Boolean(profileRes.error),
    avatarUrl: !avatarRes.error && avatarRes.data ? ((avatarRes.data as { avatar_url: string | null }).avatar_url?.trim() || null) : null,
    actionPhotoUrl: photo,
  };
}

export type StatsHalf = { card: PlayerCard | null; stats: ProfileStats | null; badges: ProfileBadge[] | null };

export async function loadStatsHalf(supabase: SupabaseClient, uid: string, accessToken: string | null): Promise<StatsHalf> {
  const [card, record, badges] = await Promise.all([
    fetchPlayerCard(supabase, uid),
    accessToken ? fetchMyRecord(accessToken) : Promise.resolve(null),
    accessToken ? fetchMyBadges(accessToken) : Promise.resolve(null),
  ]);
  const stats: ProfileStats | null = record
    ? { games: record.games, winPct: winPercent(record), potd: record.potd_count, form: Array.isArray(record.form) ? (record.form as PlayerOutcome[]) : [] }
    : null;
  return { card, stats, badges };
}
