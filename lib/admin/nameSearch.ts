/**
 * Name search for the ADMIN player pickers (Team tools, Ratings All players). Every typed word must match the first name, the last name
 * or the username, partial and in any letter case, so "sam", "RIVERA", "sam riv", "rivera sam" and a username all find the same person.
 * Extra spaces are ignored. A word typed with a trailing period ("R.") also matches without it.
 */
const MAX_TOKENS = 4;
const MAX_TOKEN_LENGTH = 40;

/** Words to look for. Keeps letters, numbers and . _ ' - only, so nothing typed can change the shape of the database filter. */
export function nameSearchTokens(q: string): string[] {
  return String(q ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._'\- ]+/gu, " ")
    .split(/\s+/)
    .map((t) => t.trim().slice(0, MAX_TOKEN_LENGTH))
    .filter(Boolean)
    .slice(0, MAX_TOKENS);
}

/** The PostgREST `or` filter for one word. */
export function nameSearchFilter(token: string): string {
  const variants = [...new Set([token, token.replace(/\.+$/, "")].filter(Boolean))];
  return variants.flatMap((t) => [`first_name.ilike.*${t}*`, `last_name.ilike.*${t}*`, `username.ilike.*${t}*`]).join(",");
}
