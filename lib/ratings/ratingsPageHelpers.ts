import type { BoardPlayer } from "@/lib/ratings/adminSetRating";

/** Pure helpers for the Ratings page: filtering and the "42 of 60 rated" line. */
export function ratedLine(players: readonly Pick<BoardPlayer, "rated">[]): string {
  return `${players.filter((p) => p.rated).length} of ${players.length} rated`;
}

export function visiblePlayers<T extends Pick<BoardPlayer, "name" | "team_name" | "rated">>(players: readonly T[], search: string, unratedOnly: boolean, ratedNow: ReadonlySet<string> = new Set(), key: (p: T) => string = () => ""): T[] {
  const q = search.trim().toLowerCase();
  return players.filter((p) => {
    // a row you just rated stays on screen until you reload, so the list does not jump under your thumb
    if (unratedOnly && p.rated && !ratedNow.has(key(p))) return false;
    if (!q) return true;
    return p.name.toLowerCase().includes(q) || p.team_name.toLowerCase().includes(q);
  });
}
