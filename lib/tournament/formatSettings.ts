import type { SupabaseClient } from "@supabase/supabase-js";
import { isMissingColumn } from "@/lib/tournament/paymentConfig";
import {
  DEFAULT_GROUP_FIELDS,
  DEFAULT_GROUP_MEETINGS,
  DEFAULT_MAX_TEAMS,
  MAX_TOURNAMENT_TEAMS,
  MIN_TOURNAMENT_TEAMS,
  defaultGroupSizes,
  parseFields,
  parseGroupLayout,
  parseMeetings,
} from "@/lib/tournament/tournamentFormat";

/**
 * A tournament's size and group settings, read defensively: a column that does not exist yet (the migration is not applied) reads as
 * its default, so the code behaves exactly as before until an admin changes something.
 */
export type TournamentFormatSettings = {
  found: boolean;
  maxTeams: number;
  /** The admin's chosen group sizes, or null to use the default for the team count. */
  groupLayout: number[] | null;
  meetings: 1 | 2;
  fieldsPerGroup: number;
  /** True when the group columns are not in the database yet. */
  columnsMissing: boolean;
};

export function parseMaxTeams(raw: unknown): number {
  const n = Math.round(Number(raw));
  return Number.isFinite(n) && n >= MIN_TOURNAMENT_TEAMS && n <= MAX_TOURNAMENT_TEAMS ? n : DEFAULT_MAX_TEAMS;
}

export async function loadTournamentFormat(admin: SupabaseClient, tournamentId: string): Promise<{ ok: true; settings: TournamentFormatSettings } | { ok: false; error: string }> {
  let columnsMissing = false;
  let r = await admin.from("tournaments").select("max_teams,group_layout,group_meetings,group_fields").eq("id", tournamentId).maybeSingle();
  if (r.error && isMissingColumn(r.error)) {
    columnsMissing = true;
    r = await admin.from("tournaments").select("max_teams").eq("id", tournamentId).maybeSingle();
  }
  if (r.error) return { ok: false, error: r.error.message };
  const row = r.data as { max_teams?: unknown; group_layout?: unknown; group_meetings?: unknown; group_fields?: unknown } | null;
  return {
    ok: true,
    settings: {
      found: !!row,
      maxTeams: row?.max_teams == null ? DEFAULT_MAX_TEAMS : parseMaxTeams(row.max_teams),
      groupLayout: parseGroupLayout(row?.group_layout),
      meetings: row?.group_meetings == null ? DEFAULT_GROUP_MEETINGS : parseMeetings(row.group_meetings),
      fieldsPerGroup: row?.group_fields == null ? DEFAULT_GROUP_FIELDS : parseFields(row.group_fields),
      columnsMissing,
    },
  };
}

/** The sizes to draw with for this many teams: the admin's layout when set, else the default table. */
export function effectiveGroupSizes(settings: Pick<TournamentFormatSettings, "groupLayout">, teamCount: number): number[] | null {
  return settings.groupLayout ?? defaultGroupSizes(teamCount);
}
