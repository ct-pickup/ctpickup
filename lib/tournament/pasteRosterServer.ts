import type { SupabaseClient } from "@supabase/supabase-js";
import { actorIsAdmin, addPlayerToTeam, loadTeamsPanel, type TeamToolOutcome } from "@/lib/tournament/adminTeamRoster";
import { applySentence, buildPreview, parsePaste, type PasteApplyResult, type PastePreview, type ProfileLite } from "@/lib/tournament/pasteRoster";

/**
 * Paste roster, server side. ADMIN only. Preview reads only; Apply re-runs the preview on the server (it never trusts what the page says) and
 * adds each "will be added" person through addPlayerToTeam, the same code as the single "Add a player" action: accepted status, cap of 10, no
 * push, no travel range, one audit line per person. Then one extra audit line for the bulk action. A failed row never hides the others.
 */
export const PASTE_ROSTER_ACTION = "admin_paste_roster";

const fail = (status: number, code: string, error: string): { ok: false; status: number; error: string; code: string } => ({ ok: false, status, code, error });
const PAGE = 1000;
const MAX_PAGES = 60;

async function loadProfiles(admin: SupabaseClient): Promise<{ profiles: ProfileLite[] } | { error: string }> {
  const out: ProfileLite[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const r = await admin.from("profiles").select("id,first_name,last_name,username").order("id", { ascending: true }).range(page * PAGE, page * PAGE + PAGE - 1);
    if (r.error) return { error: "The players did not load. Try again." };
    const rows = (r.data ?? []) as ProfileLite[];
    out.push(...rows);
    if (rows.length < PAGE) break;
  }
  return { profiles: out };
}

type Input = { actorId: string; tournamentId: string; text: unknown; picks?: unknown };

function cleanPicks(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) if (/^\d{1,5}$/.test(k) && typeof v === "string" && v) out[k] = v.slice(0, 64);
  }
  return out;
}

async function compute(admin: SupabaseClient, input: Input): Promise<TeamToolOutcome<{ preview: PastePreview }> | null> {
  if (!(await actorIsAdmin(admin, input.actorId))) return fail(403, "forbidden", "Only an admin can do this.");
  if (!input.tournamentId) return fail(400, "missing_fields", "Choose a tournament.");
  const text = typeof input.text === "string" ? input.text : "";
  if (!text.trim()) return fail(400, "empty", "Paste the teams and players first.");
  const panel = await loadTeamsPanel(admin, input.tournamentId);
  if ("error" in panel) return fail(500, "lookup_failed", panel.error);
  const parsed = parsePaste(text, panel.teams.map((t) => t.team_name));
  if (parsed.error) return fail(400, "too_long", parsed.error);
  if (!parsed.blocks.length) return fail(400, "empty", "Paste the teams and players first.");
  const profs = await loadProfiles(admin);
  if ("error" in profs) return fail(500, "lookup_failed", profs.error);
  return { ok: true, data: { preview: buildPreview({ blocks: parsed.blocks, teams: panel.teams, profiles: profs.profiles, picks: cleanPicks(input.picks) }) } };
}

export async function previewPasteRoster(admin: SupabaseClient, input: Input): Promise<TeamToolOutcome<{ preview: PastePreview }>> {
  const r = await compute(admin, input);
  return r!;
}

export async function applyPasteRoster(admin: SupabaseClient, input: Input): Promise<TeamToolOutcome<{ message: string; added: number; failed: number; results: PasteApplyResult[]; bulk_audit: boolean }>> {
  const c = await compute(admin, input);
  if (!c || !c.ok) return c as TeamToolOutcome<never>;
  const preview = c.data.preview;
  const results: PasteApplyResult[] = [];
  for (const row of preview.rows) {
    if (row.status !== "will_add" || !row.user_id || !row.captain_id) continue;
    let outcome: Awaited<ReturnType<typeof addPlayerToTeam>>;
    try {
      outcome = await addPlayerToTeam(admin, { actorId: input.actorId, captainId: row.captain_id, userId: row.user_id });
    } catch {
      outcome = fail(500, "save_failed", "The player could not be added. Nothing was changed.");
    }
    results.push({ line: row.line, team: row.team, typed: row.typed, name: row.name ?? row.typed, username: row.username ?? "", outcome: outcome.ok ? "added" : "failed", ...(outcome.ok ? {} : { message: outcome.error }) });
  }
  const added = results.filter((r) => r.outcome === "added");
  const failed = results.length - added.length;
  const skipped = preview.rows.length - results.length;
  const teams = new Set(added.map((r) => r.team)).size;
  let bulk = true;
  if (added.length > 0) {
    try {
      const { error } = await admin.from("admin_audit_log").insert({
        actor_id: input.actorId,
        action: PASTE_ROSTER_ACTION,
        detail: { tournament_id: input.tournamentId, added: added.length, failed, skipped, teams: [...new Set(added.map((r) => r.team))], by_status: preview.counts, notified: false, at: new Date().toISOString() },
      });
      bulk = !error;
    } catch {
      bulk = false;
    }
  }
  const message = applySentence(added.length, failed, teams, skipped) + (bulk ? "" : " The summary history line could not be saved, but each person's own history line was.");
  return { ok: true, data: { message, added: added.length, failed, results, bulk_audit: bulk } };
}
