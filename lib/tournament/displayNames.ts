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
