/**
 * In-memory snapshots that let a tab open instantly: the Players list and the Profile data. Filled by the quiet prefetch after Home has
 * rendered, and by the screens themselves every time they load. A screen paints from a snapshot straight away and then refreshes quietly
 * (stale while revalidate), so what is shown is never more than one refresh old, and a snapshot is dropped when the person signs out.
 *
 * Pure (no React, no `@/` imports): the root tests run it. Snapshots are keyed by the signed-in user id, so one person's data is never
 * shown to another.
 */

export type Snapshot<T> = { userId: string; key: string; at: number; value: T };

export function createSnapshotStore<T>(opts: { ttlMs?: number; now?: () => number } = {}) {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 10 * 60_000;
  let current: Snapshot<T> | null = null;
  return {
    set(userId: string, key: string, value: T) {
      if (!userId) return;
      current = { userId, key, at: now(), value };
    },
    /** The snapshot for this person and key, however old it is (the screen then refreshes it), or null. */
    get(userId: string | null | undefined, key: string): T | null {
      if (!userId || !current || current.userId !== userId || current.key !== key) return null;
      return current.value;
    },
    isFresh(userId: string | null | undefined, key: string): boolean {
      if (!userId || !current || current.userId !== userId || current.key !== key) return false;
      return now() - current.at < ttl;
    },
    clear() {
      current = null;
    },
  };
}

/** Player cards by user id, shared by the Players list and its prefetch, so a first open does not wait on a second round trip. */
export function createCardCache<C>(max = 400) {
  const map = new Map<string, C>();
  return {
    putAll(cards: ReadonlyMap<string, C>) {
      for (const [id, c] of cards) {
        map.delete(id);
        map.set(id, c);
      }
      while (map.size > max) map.delete(map.keys().next().value as string);
    },
    /** All the cards asked for, or null when any is missing (then the caller fetches). */
    getAll(ids: readonly string[]): Map<string, C> | null {
      const out = new Map<string, C>();
      for (const id of ids) {
        const c = map.get(id);
        if (c === undefined) return null;
        out.set(id, c);
      }
      return out;
    },
    clear() {
      map.clear();
    },
  };
}
