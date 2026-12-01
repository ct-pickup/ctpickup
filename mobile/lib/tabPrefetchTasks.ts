import type { SupabaseClient } from "@supabase/supabase-js";
import { Image } from "react-native";

import { firstScreenFromLeaderboards } from "@/lib/firstScreen";
import { fetchLeaderboardsJson } from "@/lib/leaderboardsApi";
import { loadProfileHalf, loadStatsHalf, type ProfileHalf } from "@/lib/profileBundle";
import { fetchPlayerCards } from "@/lib/starRatings";
import { cardCache, leaderboardKey, leaderboardStore, profileHalfStore, statsHalfStore } from "@/lib/tabSnapshots";
import type { PrefetchTask } from "@/lib/tabPrefetchCore";

/**
 * The tasks, in the order they run: Players first page, then the person's own Profile. Each calls the same function the screen calls,
 * with the screen's own default filters (all regions, all genders), for the signed in person only.
 */
export function buildTabPrefetchTasks(ctx: {
  supabase: SupabaseClient;
  userId: string;
  token: string;
  prefetchImage?: (url: string) => Promise<unknown>;
}): PrefetchTask[] {
  const prefetchImage = ctx.prefetchImage ?? ((u: string) => Image.prefetch(u));
  return [
    {
      id: "players",
      run: async (signal) => {
        const r = await fetchLeaderboardsJson({ token: ctx.token, region: "ALL", gender: "all" });
        if (!r.ok || signal.cancelled()) return;
        leaderboardStore.set(ctx.userId, leaderboardKey("ALL", "all"), { json: r.json });
        const { ids, avatars } = firstScreenFromLeaderboards(r.json);
        const wanted = [...ids, ctx.userId];
        const cards = await fetchPlayerCards(ctx.supabase, wanted);
        if (signal.cancelled()) return;
        cardCache.putAll(cards);
        await Promise.all(avatars.map((u) => prefetchImage(u).catch(() => undefined)));
      },
    },
    {
      id: "profile",
      run: async (signal) => {
        const half = await loadProfileHalf<Record<string, unknown>>(ctx.supabase, ctx.userId);
        if (signal.cancelled()) return;
        if (!half.profileError) profileHalfStore.set(ctx.userId, "me", half as ProfileHalf<Record<string, unknown>>);
        const stats = await loadStatsHalf(ctx.supabase, ctx.userId, ctx.token);
        if (signal.cancelled()) return;
        statsHalfStore.set(ctx.userId, "me", stats);
        if (half.avatarUrl) await prefetchImage(half.avatarUrl).catch(() => undefined);
      },
    },
  ];
}
