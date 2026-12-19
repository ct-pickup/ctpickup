import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import { DEFAULT_TIEBREAK_RULE, parseTiebreakRule, type TiebreakRule } from "@/lib/tournament/tiebreak";

/**
 * A tournament's table tiebreaker, read defensively: the column (tournaments.tiebreak_rule, migration 20261220000000) may not exist yet, and
 * then every tournament reads as the standard rule, exactly as before. A lookup that fails also reads as standard, never as a crash.
 */
export async function loadTiebreakRule(admin: SupabaseClient, tournamentId: string): Promise<{ rule: TiebreakRule; columnMissing: boolean }> {
  try {
    const r = await admin.from("tournaments").select("tiebreak_rule").eq("id", tournamentId).maybeSingle();
    if (r.error) return { rule: DEFAULT_TIEBREAK_RULE, columnMissing: isMissingColumn(r.error) };
    return { rule: parseTiebreakRule((r.data as { tiebreak_rule?: unknown } | null)?.tiebreak_rule), columnMissing: false };
  } catch {
    return { rule: DEFAULT_TIEBREAK_RULE, columnMissing: false };
  }
}
