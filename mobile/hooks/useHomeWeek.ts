import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";

import { useAuth } from "@/context/AuthContext";
import { useSelectedRegion } from "@/context/SelectedRegionContext";
import { EMPTY_WEEK, type WeekData } from "@/lib/homeCalendarDay";
import { createWeekCache } from "@/lib/homeWeekCache";
import { parseTournamentList } from "@/lib/tournamentEntryCore";
import { fetchHomeCalendarWeek } from "@/lib/siteApi";

type Args = { token: string; userId: string; region: string; from: string; to: string };

function parseWeek(json: unknown): WeekData | null {
  if (!json || typeof json !== "object") return null;
  const o = json as Record<string, unknown>;
  if (!Array.isArray(o.mine) || !Array.isArray(o.open)) return null;
  return {
    mine: o.mine as WeekData["mine"],
    open: o.open as WeekData["open"],
    tournaments: parseTournamentList({ tournaments: o.tournaments ?? [] }),
  };
}

/** One cache for the whole app run, keyed by who, where and which week, so a signed-out user's weeks never reach the next user. */
const cache = createWeekCache<Args>({
  keyOf: (a) => `${a.userId}|${a.region}|${a.from}|${a.to}`,
  fetcher: async (a) => {
    const r = await fetchHomeCalendarWeek(a.token, a.from, a.to, a.region);
    return r.ok ? parseWeek(r.json) : null;
  },
});

/**
 * One visible week for the Home calendar, in a single request, cached so switching days costs nothing. It shows what is cached
 * straight away (even a minute old) and refreshes quietly. `refresh` is for pull to refresh and for after joining.
 */
export function useHomeWeek(from: string, to: string): { data: WeekData; loading: boolean; refresh: () => Promise<void> } {
  const { session } = useAuth();
  const { region } = useSelectedRegion();
  const token = session?.access_token ?? "";
  const userId = session?.user?.id ?? "";
  const args = useMemo<Args | null>(() => (token && userId && region ? { token, userId, region, from, to } : null), [token, userId, region, from, to]);

  const cached = useSyncExternalStore(
    cache.subscribe,
    () => (args ? cache.peek(args) : null),
    () => null,
  );
  useEffect(() => {
    if (args) cache.ensure(args);
  }, [args]);

  const refresh = useCallback(async () => {
    if (args) await cache.refresh(args);
  }, [args]);

  return { data: cached ?? EMPTY_WEEK, loading: args != null && cached == null, refresh };
}
