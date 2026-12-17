/**
 * How a person's name is shown to other players in a tournament: first name and the first letter of the last name ("Sam R."), never a
 * full name and never a username. One definition, used by the bracket, the MVP vote and the public tournament list.
 */

/** "Sam Rivera" -> "Sam R.", "Sam" -> "Sam", "" -> "Player". Already shortened names ("Sam R.") stay as they are. */
export function publicPersonName(raw: unknown): string {
  const s = typeof raw === "string" ? raw.replace(/^@/, "").trim().replace(/\s+/g, " ") : "";
  if (!s) return "Player";
  const parts = s.split(" ");
  const first = parts[0]!;
  if (parts.length === 1) return first;
  const last = parts[parts.length - 1]!;
  const initial = last.replace(/\./g, "").charAt(0).toUpperCase();
  return initial ? `${first} ${initial}.` : first;
}

/** From a profile's two name columns: "Sam R.", or the first name alone, or "Player". */
export function profileDisplayName(first: unknown, last: unknown): string {
  const f = String(first ?? "").trim();
  const l = String(last ?? "").trim().charAt(0).toUpperCase();
  if (f && l) return `${f} ${l}.`;
  return f || "Player";
}

/**
 * The FULL name from a profile's two name columns, for ADMIN-ONLY screens and routes ("Sam Rivera"). Extra spaces collapse, a missing
 * last (or first) name leaves no gap and no dangling period, and a profile with neither is "Player". Player-facing and public routes must
 * never use this: they use profileDisplayName ("Sam R.") or publicPersonName.
 */
export function fullPersonName(first: unknown, last: unknown): string {
  const clean = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().replace(/^\.+|\.+$/g, "").trim();
  const f = clean(first);
  const l = clean(last);
  return [f, l].filter(Boolean).join(" ") || "Player";
}
