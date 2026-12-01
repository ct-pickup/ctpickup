/**
 * Tiny timing marks for "how long until the screen has content". Off unless a dev build or EXPO_PUBLIC_PERF_LOG=1, so a release build
 * never logs. Usage: perfStart("players:first"), then perfEnd("players:first") when the content is on screen.
 */
type Clock = () => number;
const marks = new Map<string, number>();

export function perfEnabled(): boolean {
  return (typeof __DEV__ !== "undefined" && __DEV__) || process.env.EXPO_PUBLIC_PERF_LOG === "1";
}

export function perfStart(label: string, now: Clock = Date.now): void {
  if (!perfEnabled()) return;
  marks.set(label, now());
}

/** Logs "[perf] label 123ms" once per start. Returns the milliseconds, or null when there was no start or logging is off. */
export function perfEnd(label: string, now: Clock = Date.now, log: (line: string) => void = console.log): number | null {
  if (!perfEnabled()) return null;
  const t0 = marks.get(label);
  if (t0 == null) return null;
  marks.delete(label);
  const ms = Math.round(now() - t0);
  log(`[perf] ${label} ${ms}ms`);
  return ms;
}

/** A finished piece of background work, e.g. a prefetch task. */
export function perfNote(label: string, ms: number, log: (line: string) => void = console.log): void {
  if (!perfEnabled()) return;
  log(`[perf] ${label} ${Math.round(ms)}ms`);
}
