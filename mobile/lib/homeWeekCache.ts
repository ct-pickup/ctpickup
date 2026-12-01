/**
 * A small in-memory cache for the Home calendar's weekly responses, so switching days (or coming back to Home) is instant.
 * Pure: the fetcher and the clock are passed in, so the root tests drive it.
 *
 *   fresh   younger than ttlMs: served as is, no request.
 *   stale   older: served at once, and refreshed quietly in the background.
 *   one request per key at a time, however many callers ask.
 */
import type { WeekData } from "./homeCalendarDay";

export type WeekFetcher<A> = (args: A) => Promise<WeekData | null>;

export function createWeekCache<A>(opts: { fetcher: WeekFetcher<A>; keyOf: (args: A) => string; ttlMs?: number; now?: () => number }) {
  const ttl = opts.ttlMs ?? 60_000;
  const now = opts.now ?? Date.now;
  const store = new Map<string, { data: WeekData; at: number }>();
  const inflight = new Map<string, Promise<WeekData | null>>();
  const listeners = new Set<() => void>();
  const emit = () => listeners.forEach((l) => l());

  function request(args: A): Promise<WeekData | null> {
    const key = opts.keyOf(args);
    const running = inflight.get(key);
    if (running) return running;
    const p = opts
      .fetcher(args)
      .then((data) => {
        if (data) {
          store.set(key, { data, at: now() });
          emit();
        }
        return data;
      })
      .catch(() => null)
      .finally(() => inflight.delete(key));
    inflight.set(key, p);
    return p;
  }

  return {
    /** What is cached for these args right now, if anything (stale or not). */
    peek(args: A): WeekData | null {
      return store.get(opts.keyOf(args))?.data ?? null;
    },
    /** Fresh data is returned without a request; stale data is returned and refreshed in the background; nothing waits for the network. */
    ensure(args: A): { data: WeekData | null; fetching: boolean } {
      const key = opts.keyOf(args);
      const hit = store.get(key);
      if (hit && now() - hit.at < ttl) return { data: hit.data, fetching: false };
      void request(args);
      return { data: hit?.data ?? null, fetching: true };
    },
    /** Always asks (pull to refresh, after joining). Keeps showing the old data until the new arrives. */
    refresh: request,
    clear() {
      store.clear();
      emit();
    },
    subscribe(l: () => void) {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    get requestsInFlight() {
      return inflight.size;
    },
  };
}
