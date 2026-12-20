"use client";

import { useState } from "react";
import { TIEBREAK_DESCRIPTION, TIEBREAK_LABEL, TIEBREAK_RULES, parseTiebreakRule, type TiebreakRule } from "@/lib/tournament/tiebreak";
import type { ScheduleReport } from "@/lib/tournament/groupSchedule";

type ApiReply = { status: number; json: (Record<string, unknown> & { report?: ScheduleReport }) | null };
type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<ApiReply>;

const TOURNAMENTS = "/api/admin/tournaments";
const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";
const btnPrimary = `${btn} bg-pitch text-on-pitch`;
const btnQuiet = `${btn} border border-line bg-overlay-subtle text-ink`;
const field = "mt-1 block min-h-[48px] w-full rounded-button border border-line bg-card px-3 text-ink";

const EXAMPLE = "10:00, 1, Team One, Team Two\n10:00, 2, Team Three, Team Four\n10:10, 1, Team One, Team Three";

/** What a checked schedule comes to, in plain words. */
export function summaryText(r: ScheduleReport): string {
  const s = r.summary;
  if (!s) return "No matches found.";
  const games = s.games_min === s.games_max ? `each plays ${s.games_min} games` : `they play ${s.games_min} to ${s.games_max} games`;
  const opp = s.opponents_min === s.opponents_max ? `against ${s.opponents_min} different teams` : `against ${s.opponents_min} to ${s.opponents_max} different teams`;
  return `${s.matches} matches in ${s.slots} time slots (${s.first_time} to ${s.last_time}) on ${s.fields} fields. ${s.teams} teams, ${games}, ${opp}.`;
}

/**
 * Admin only (the server enforces it). The table tiebreaker for this tournament, and "Import group schedule": paste lines of
 * "time, field, team A, team B", check them, then import. Nothing here decides anything: the server checks, matches names and saves.
 */
export default function ScheduleTools(props: {
  tournamentId: string;
  api: Api;
  rule: string | undefined;
  disabled: boolean;
  onChanged: () => Promise<void> | void;
  askConfirm: (c: { title: string; body: string; run: () => void }) => void;
  say: (m: { kind: "ok" | "error"; text: string }) => void;
}) {
  const { tournamentId, api, disabled, onChanged, askConfirm, say } = props;
  // null = show the saved rule; the page remounts this panel (key) when another tournament is picked.
  const [choice, setChoice] = useState<TiebreakRule | null>(null);
  const saved = parseTiebreakRule(props.rule);
  const rule = choice ?? saved;
  const [text, setText] = useState("");
  const [date, setDate] = useState("");
  const [notify, setNotify] = useState(false);
  const [report, setReport] = useState<ScheduleReport | null>(null);
  const [replace, setReplace] = useState<{ total_matches: number; scored_matches: number } | null>(null);
  const [working, setWorking] = useState<string | null>(null);

  async function saveRule() {
    if (working) return;
    setWorking("rule");
    const r = await api("POST", TOURNAMENTS, { action: "set_tiebreak_rule", tournament_id: tournamentId, rule });
    setWorking(null);
    if (r.status !== 200) return say({ kind: "error", text: String(r.json?.error ?? "That did not save.") });
    setChoice(null);
    say({ kind: "ok", text: `Tiebreakers set to ${TIEBREAK_LABEL[rule]}. The table order and the next Generate knockout use it.` });
    await onChanged();
  }

  const body = (extra: Record<string, unknown>) => ({ action: "import_group_schedule", tournament_id: tournamentId, text, ...(date.trim() ? { date: date.trim() } : {}), notify, ...extra });

  async function check() {
    if (working) return;
    setWorking("check");
    const r = await api("POST", TOURNAMENTS, body({ dry_run: true }));
    setWorking(null);
    if (r.status === 200) {
      setReport((r.json?.report as ScheduleReport) ?? null);
      setReplace((r.json?.will_replace as { total_matches: number; scored_matches: number }) ?? null);
      return;
    }
    setReport(r.json?.report ?? null);
    setReplace(null);
    say({ kind: "error", text: String(r.json?.error ?? "That did not check.") });
  }

  async function run(confirmWipe: boolean) {
    if (working) return;
    setWorking("import");
    const r = await api("POST", TOURNAMENTS, body(confirmWipe ? { confirm_wipe: true } : {}));
    setWorking(null);
    if (r.status === 409 && r.json?.code === "confirm_required") {
      askConfirm({ title: "Delete and replace?", body: String(r.json.error ?? "This deletes every match and group."), run: () => void run(true) });
      return;
    }
    if (r.status !== 200) {
      setReport(r.json?.report ?? null);
      return say({ kind: "error", text: String(r.json?.error ?? "That did not import.") });
    }
    const saved = r.json?.field_numbers_saved === false ? " Field numbers were not saved: the database update 20261220000000 is not applied yet." : "";
    say({ kind: "ok", text: `Schedule imported: ${(r.json?.report as ScheduleReport | undefined)?.matches.length ?? 0} matches in one table.${saved}${r.json?.notified ? ` ${r.json.notified} people were told the bracket is live.` : ""}` });
    setReport(null);
    await onChanged();
  }

  return (
    <details className="rounded-card border border-line bg-card p-3">
      <summary className="min-h-[48px] cursor-pointer py-3 font-serif text-h3 font-bold text-ink">Group schedule and tiebreakers</summary>
      <div className="space-y-5 pt-2">
        <div className="space-y-2">
          <label className="block text-small font-semibold text-ink">
            Table tiebreakers
            <select className={field} value={rule} onChange={(e) => setChoice(parseTiebreakRule(e.target.value))} disabled={disabled || working !== null}>
              {TIEBREAK_RULES.map((r) => (
                <option key={r} value={r}>
                  {TIEBREAK_LABEL[r]}
                </option>
              ))}
            </select>
          </label>
          <p className="text-small text-muted">{TIEBREAK_DESCRIPTION[rule]}</p>
          <button className={btnQuiet} disabled={disabled || working !== null || rule === saved} onClick={() => void saveRule()}>
            {working === "rule" ? "Saving…" : "Save tiebreakers"}
          </button>
        </div>

        <div className="space-y-2 border-t border-line pt-4">
          <h3 className="text-small font-semibold text-ink">Import group schedule</h3>
          <p className="text-small text-muted">
            One line per match: time, field, team A, team B. Team names must match the approved teams exactly (capitals and spacing do not matter). Importing puts every team in one table and replaces the existing group matches.
          </p>
          <textarea
            aria-label="Schedule lines"
            className="block min-h-[180px] w-full rounded-button border border-line bg-card p-3 font-mono text-small text-ink"
            placeholder={EXAMPLE}
            value={text}
            spellCheck={false}
            onChange={(e) => {
              setText(e.target.value);
              setReport(null);
            }}
          />
          <label className="block text-small font-semibold text-ink">
            Date of play (optional, YYYY-MM-DD; default is the tournament date)
            <input className={field} value={date} inputMode="numeric" placeholder="2026-12-22" onChange={(e) => setDate(e.target.value)} />
          </label>
          <label className="flex min-h-[48px] items-center gap-3 text-small text-ink">
            <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} /> Also tell the teams the bracket is live (sends a notification)
          </label>
          <div className="flex flex-wrap gap-3">
            <button className={btnQuiet} disabled={disabled || working !== null || !text.trim()} onClick={() => void check()}>
              {working === "check" ? "Checking…" : "Check schedule"}
            </button>
            <button className={btnPrimary} disabled={disabled || working !== null || !text.trim()} onClick={() => void run(false)}>
              {working === "import" ? "Importing…" : "Import schedule"}
            </button>
          </div>

          {report && !report.ok ? (
            <div role="alert" className="space-y-1 rounded-card border border-warning p-3 text-small text-ink">
              <p className="font-semibold">Not imported. Fix these and try again:</p>
              <ul className="list-disc pl-5">
                {report.problems.map((p, i) => (
                  <li key={i}>{p}</li>
                ))}
              </ul>
              {report.more_problems ? <p className="text-muted">…and {report.more_problems} more.</p> : null}
            </div>
          ) : null}
          {report && report.ok ? (
            <div role="status" className="space-y-1 rounded-card border border-line bg-overlay-subtle p-3 text-small text-ink">
              <p className="font-semibold">The schedule is valid. Nothing is saved until you press Import.</p>
              <p>{summaryText(report)}</p>
              {report.warnings.map((w, i) => (
                <p key={i} className="text-muted">
                  {w}
                </p>
              ))}
              {replace && replace.total_matches > 0 ? (
                <p>
                  Importing deletes {replace.total_matches} existing {replace.total_matches === 1 ? "match" : "matches"} ({replace.scored_matches} scored).
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
    </details>
  );
}
