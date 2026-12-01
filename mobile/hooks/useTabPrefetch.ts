import NetInfo from "@react-native-community/netinfo";
import { useEffect, useRef } from "react";
import { AppState } from "react-native";

import { useAuth } from "@/context/AuthContext";
import { perfNote } from "@/lib/perfLog";
import { clearTabSnapshots } from "@/lib/tabSnapshots";
import { buildTabPrefetchTasks } from "@/lib/tabPrefetchTasks";
import { connectionAllowsPrefetch, startTabPrefetch } from "@/lib/tabPrefetchCore";

/**
 * Warms the Players and Profile tabs once per app launch, after Home has rendered and the app is idle. Quiet by design: one task at a time,
 * seconds apart, never for a logged out person, skipped on a poor or metered connection, and stopped if the app goes to the background
 * or the person signs out. There is no battery saver API in this app, so the connection check is the stand in for a "go easy" signal.
 */
export function useTabPrefetch(homeReady: boolean) {
  const { session, supabase } = useAuth();
  const userId = session?.user?.id ?? null;
  const token = session?.access_token ?? null;
  const connection = useRef<Parameters<typeof connectionAllowsPrefetch>[0]>({ isConnected: null, isInternetReachable: null });

  useEffect(() => NetInfo.addEventListener((s) => {
    connection.current = { isConnected: s.isConnected, isInternetReachable: s.isInternetReachable, type: s.type, isConnectionExpensive: (s.details as { isConnectionExpensive?: boolean } | null)?.isConnectionExpensive ?? null, cellularGeneration: (s.details as { cellularGeneration?: string | null } | null)?.cellularGeneration ?? null };
  }), []);

  useEffect(() => {
    if (!userId) {
      clearTabSnapshots(); // signed out: nothing of the last person stays in memory
      return;
    }
    if (!homeReady || !supabase || !token) return;
    const run = startTabPrefetch({
      tasks: buildTabPrefetchTasks({ supabase, userId, token }),
      gate: () => ({ loggedIn: Boolean(userId), connectionOk: connectionAllowsPrefetch(connection.current) }),
      onTask: (id, ms) => perfNote(`prefetch:${id}`, ms),
    });
    const sub = AppState.addEventListener("change", (st) => {
      if (st !== "active") run.cancel();
    });
    return () => {
      sub.remove();
      run.cancel();
    };
  }, [homeReady, userId, token, supabase]);
}
