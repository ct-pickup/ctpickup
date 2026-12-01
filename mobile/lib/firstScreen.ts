/** How many avatars of the first screen are warmed. */
export const AVATAR_PREFETCH_COUNT = 12;

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => v != null && typeof v === "object";

/** The user ids and avatar urls of the Stars list the Players tab shows first, read from the same answer the screen reads. */
export function firstScreenFromLeaderboards(json: unknown): { ids: string[]; avatars: string[] } {
  const tiers = isRow(json) && Array.isArray(json.tiers) ? (json.tiers as unknown[]) : [];
  const rows = tiers.filter(isRow).filter((r) => typeof r.user_id === "string");
  return {
    ids: rows.map((r) => String(r.user_id)),
    avatars: rows
      .map((r) => (typeof r.avatar_url === "string" ? r.avatar_url.trim() : ""))
      .filter((u) => u.startsWith("http"))
      .slice(0, AVATAR_PREFETCH_COUNT),
  };
}
