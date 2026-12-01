/**
 * The quiet prefetch of the first screen of each tab, as a small scheduler. Pure: timers, the clock and every rule are passed in,
 * so the root tests drive it.
 *
 *   - It starts only after Home has rendered and the app has been idle for `idleMs`.
 *   - It runs ONCE per app launch (a module flag), not on every tab change or remount.
 *   - Tasks run one at a time, in order, `staggerMs` apart, so they never compete with Home or with each other.
 *   - It does nothing for a logged out user, on a poor or expensive connection, or when the caller says to skip.
 *   - cancel() (the user left Home quickly, signed out) stops everything not yet started and the run is not counted as done.
 */

export type PrefetchTask = { id: string; run: (signal: { cancelled: () => boolean }) => Promise<void> };
export type Gate = { loggedIn: boolean; connectionOk: boolean };

export type Scheduler = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

let startedThisLaunch = false;
export function resetPrefetchForTests() {
  startedThisLaunch = false;
}
export function prefetchAlreadyStarted(): boolean {
  return startedThisLaunch;
}

export function startTabPrefetch(opts: {
  tasks: readonly PrefetchTask[];
  gate: () => Gate;
  idleMs?: number;
  staggerMs?: number;
  scheduler?: Scheduler;
  onSkip?: (reason: "logged_out" | "poor_connection" | "already_started") => void;
  onTask?: (id: string, ms: number) => void;
  now?: () => number;
}): { cancel: () => void } {
  const sched: Scheduler = opts.scheduler ?? { setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };
  const idleMs = opts.idleMs ?? 1500;
  const staggerMs = opts.staggerMs ?? 1200;
  const now = opts.now ?? Date.now;
  let cancelled = false;
  let handle: unknown = null;
  let finished = false;

  if (startedThisLaunch) {
    opts.onSkip?.("already_started");
    return { cancel: () => undefined };
  }

  const g0 = opts.gate();
  if (!g0.loggedIn) {
    opts.onSkip?.("logged_out");
    return { cancel: () => undefined };
  }
  if (!g0.connectionOk) {
    opts.onSkip?.("poor_connection");
    return { cancel: () => undefined };
  }

  startedThisLaunch = true;
  let i = 0;
  const next = () => {
    if (cancelled) return;
    if (i >= opts.tasks.length) {
      finished = true;
      return;
    }
    // The rules are checked again before every task: a person who signed out, or lost signal, in between gets nothing more.
    const g = opts.gate();
    if (!g.loggedIn || !g.connectionOk) return;
    const task = opts.tasks[i++]!;
    const t0 = now();
    void task
      .run({ cancelled: () => cancelled })
      .catch(() => undefined)
      .finally(() => {
        opts.onTask?.(task.id, now() - t0);
        if (cancelled) return;
        handle = sched.setTimeout(next, staggerMs);
        if (i >= opts.tasks.length) finished = true;
      });
  };
  handle = sched.setTimeout(next, idleMs);

  return {
    cancel() {
      cancelled = true;
      if (handle != null) sched.clearTimeout(handle);
      // Stopped before it finished: a later start (back in the foreground, signed in again) may try again. A finished run is final.
      if (!finished) startedThisLaunch = false;
    },
  };
}

/** Poor means: offline, the internet not reachable, a metered (expensive) link on a slow cellular generation, or a slow cellular link. */
export function connectionAllowsPrefetch(s: {
  isConnected: boolean | null;
  isInternetReachable: boolean | null;
  type?: string;
  isConnectionExpensive?: boolean | null;
  cellularGeneration?: string | null;
}): boolean {
  if (s.isConnected === false || s.isInternetReachable === false) return false;
  if (s.type === "cellular") {
    if (s.cellularGeneration === "2g" || s.cellularGeneration === "3g") return false;
    if (s.isConnectionExpensive === true && s.cellularGeneration == null) return false;
  }
  return true;
}
