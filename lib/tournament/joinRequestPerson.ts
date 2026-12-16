import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";

/**
 * Which column of tournament_join_requests holds the player who asked to join a team.
 *
 * The repo migration (20260511143000) calls it requester_user_id, but it only said "create table if not exists", so production kept the
 * table it already had, which has user_id. A database built from the repo has requester_user_id. Migration 20261203000000 gives every
 * database both columns and keeps them equal. Until it is applied, and in every database, the server asks once which one exists and uses it,
 * so "Request to join" works before and after the migration, in production and in dev.
 */
export type JoinRequestPersonColumn = "requester_user_id" | "user_id";

const CACHE_MS = 5 * 60_000;
let cached: { col: JoinRequestPersonColumn; at: number } | null = null;

export function resetJoinRequestPersonColumnForTests() {
  cached = null;
}

export async function joinRequestPersonColumn(admin: SupabaseClient, now: number = Date.now()): Promise<JoinRequestPersonColumn> {
  if (cached && now - cached.at < CACHE_MS) return cached.col;
  const probe = await admin.from("tournament_join_requests").select("requester_user_id").limit(1);
  if (!probe.error) {
    cached = { col: "requester_user_id", at: now };
    return "requester_user_id";
  }
  if (isMissingColumn(probe.error)) {
    cached = { col: "user_id", at: now };
    return "user_id";
  }
  // Some other failure (the table itself, the network): do not remember it; the real query will say what is wrong.
  return "requester_user_id";
}

/** The player a join request row is about, whichever column the database has. */
export function personOfJoinRequest(row: Record<string, unknown> | null | undefined): string {
  const v = row?.requester_user_id ?? row?.user_id;
  return typeof v === "string" ? v : "";
}

/**
 * A row as the released app expects it: always with requester_user_id (its type has that field), plus every other column unchanged.
 * Nothing is removed, so a database that has both columns answers exactly as before.
 */
export function joinRequestForApp<T extends Record<string, unknown>>(row: T): T & { requester_user_id: string } {
  return { ...row, requester_user_id: personOfJoinRequest(row) };
}
