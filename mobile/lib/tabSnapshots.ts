import type { ProfileHalf, StatsHalf } from "@/lib/profileBundle";
import type { PlayerCard } from "@/lib/starRatings";
import { createCardCache, createSnapshotStore } from "@/lib/tabCache";

/** The app's tab snapshots (see tabCache.ts). One instance each, for the whole app run. */
export const leaderboardStore = createSnapshotStore<{ json: unknown }>({ ttlMs: 5 * 60_000 });
export const profileHalfStore = createSnapshotStore<ProfileHalf<Record<string, unknown>>>();
export const statsHalfStore = createSnapshotStore<StatsHalf>();
export const cardCache = createCardCache<PlayerCard>();

export const leaderboardKey = (region: string, gender: string) => `${region}|${gender}`;

/** Signed out: nothing of the last person is kept. */
export function clearTabSnapshots() {
  leaderboardStore.clear();
  profileHalfStore.clear();
  statsHalfStore.clear();
  cardCache.clear();
}
