"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSupabaseBrowser } from "@/lib/supabase/useSupabaseBrowser";
import { ratingReasonText } from "@/shared/ratedTournament";
import ScheduleTools from "@/app/admin/scoring/ScheduleTools";
import LiveLinkPanel from "@/app/admin/scoring/LiveLinkPanel";
import TeamReportsPanel from "@/app/admin/scoring/TeamReportsPanel";
import SeasonPanel from "@/app/admin/scoring/SeasonPanel";
import type { RatingOptionsView } from "@/shared/ratedTournament";
import StandingsPanel, { type RankedStanding, type StandingRow } from "@/app/admin/scoring/StandingsPanel";
import {
  buildLogScoreBody,
  draftFromMatch,
  draftProblem,
  fieldPlan,
  friendlyError,
  matchMarker,
  matchPlace,
  needsPenaltyWinner,
  parseScore,
  sectionsForScoring,
  type AdminMatch,
  type AdminTeam,
  type GoalDraft,
  type ScoreDraft,
} from "@/lib/tournament/scoringUi";

type Tournament = { id: string; title: string; slug?: string | null; is_active?: boolean | null };
type RosterPlayer = { name: string; team_id: string; team_name: string };
type Goal = { team_id: string; scorer_name: string; minute: number | null; is_own_goal: boolean };
type Loaded = {
  teams: AdminTeam[];
  matches: AdminMatch[];
  roster_players: RosterPlayer[];
  match_goals: Record<string, Goal[]>;
  tournament_status: { is_active: boolean; canceled: boolean; finished: boolean };
  standings: StandingRow[];
  standings_ranked: RankedStanding[];
  tiebreak_rule: string;
  rating_options?: RatingOptionsView;
};

type Reply = Partial<Loaded> & {
  error?: string;
  code?: string;
  message?: string;
  affected?: string[];
  warnings?: string[];
  already_finished?: boolean;
  rating?: { status?: string; reason?: string | null };
  tournaments?: Tournament[];
};

const BRACKET = "/api/admin/tournaments/bracket";
const DRAFT_KEY = (matchId: string) => `scoring-draft:${matchId}`;

function saveDraftLocal(id: string, d: ScoreDraft | null) {
  try {
    if (d) localStorage.setItem(DRAFT_KEY(id), JSON.stringify(d));
    else localStorage.removeItem(DRAFT_KEY(id));
  } catch {
    /* storage can be blocked: the numbers stay on screen anyway */
  }
}
function readDraftLocal(id: string): ScoreDraft | null {
  try {
    const raw = localStorage.getItem(DRAFT_KEY(id));
    return raw ? (JSON.parse(raw) as ScoreDraft) : null;
  } catch {
    return null;
  }
}

const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";
const btnPrimary = `${btn} bg-pitch text-on-pitch`;
const btnQuiet = `${btn} border border-line bg-overlay-subtle text-ink`;
const input = "min-h-[48px] w-20 rounded-button border border-line bg-card px-3 text-center font-serif text-h3 font-bold text-ink";

function Marker({ m }: { m: AdminMatch }) {
  const label = matchMarker(m);
  const tone = label === "Live" ? "bg-pitch text-on-pitch" : label === "Final" ? "bg-overlay text-ink" : label === "Not scored" ? "border border-warning text-ink" : "text-muted";
  return <span className={`inline-block rounded-button px-2 py-1 text-caption font-semibold ${tone}`}>{label}</span>;
}

export default function ScoringClient() {
  const { supabase, isReady } = useSupabaseBrowser();
  const [token, setToken] = useState<string | null>(null);
  const [tournaments, setTournaments] = useState<Tournament[]>([]);
  const [tid, setTid] = useState("");
  const [data, setData] = useState<Loaded | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ScoreDraft | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [confirm, setConfirm] = useState<{ title: string; body: string; run: () => void } | null>(null);
  const lock = useRef(false);

  useEffect(() => {
    if (!supabase) return;
    void supabase.auth.getSession().then((s) => setToken(s.data.session?.access_token ?? null));
  }, [supabase]);

  const api = useCallback(
    async (method: "GET" | "POST", url: string, body?: unknown): Promise<{ status: number; json: Reply | null }> => {
      try {
        const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token ?? ""}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
        const json = await res.json().catch(() => null);
        return { status: res.status, json };
      } catch {
        return { status: 0, json: null };
      }
    },
    [token],
  );

  useEffect(() => {
    if (!token) return;
    void api("GET", "/api/admin/tournaments").then((r) => {
      if (r.status !== 200) return setLoadError(friendlyError(r.status, r.json));
      const list = (r.json?.tournaments ?? []) as Tournament[];
      setTournaments(list);
      const active = list.find((t) => t.is_active) ?? list[0];
      if (active) setTid(active.id);
    });
  }, [token, api]);

  const load = useCallback(async () => {
    if (!tid) return;
    const r = await api("GET", `${BRACKET}?tournament_id=${encodeURIComponent(tid)}`);
    if (r.status !== 200) return setLoadError(friendlyError(r.status, r.json));
    setLoadError(null);
    setData(r.json as Loaded);
  }, [api, tid]);

  useEffect(() => {
    setData(null);
    setOpenId(null);
    if (tid && token) void load();
  }, [tid, token, load]);

  const teamName = useMemo(() => new Map((data?.teams ?? []).map((t) => [t.id, t.team_name])), [data]);
  const nameOf = (id: string | null) => (id ? (teamName.get(id) ?? "Team") : "To be decided");
  const sections = useMemo(() => sectionsForScoring(data?.matches ?? []), [data]);
  const plan = useMemo(() => fieldPlan(data?.matches ?? [], 4), [data]);

  /** One request at a time: a second tap while one is running does nothing. */
  async function guarded(key: string, run: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(key);
    setMessage(null);
    try {
      await run();
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  function open(m: AdminMatch) {
    setOpenId(m.id);
    setDraft(readDraftLocal(m.id) ?? draftFromMatch(m, data?.match_goals[m.id] ?? []));
    setMessage(null);
  }

  async function post(body: Record<string, unknown>) {
    return api("POST", BRACKET, { tournament_id: tid, ...body });
  }

  async function save(m: AdminMatch, confirmReset: boolean) {
    if (!draft) return;
    const problem = draftProblem(m, draft);
    if (problem) return setMessage({ kind: "error", text: problem });
    await guarded(`save:${m.id}`, async () => {
      saveDraftLocal(m.id, draft);
      const r = await post(buildLogScoreBody(tid, m, draft, confirmReset));
      if (r.status === 409 && r.json?.code === "confirm_reset") {
        const list = Array.isArray(r.json.affected) && r.json.affected.length ? r.json.affected.join(", ") : "later matches";
        setConfirm({ title: "This changes who plays next", body: `Saving will clear the result of: ${list}. Those matches get the new teams.`, run: () => void save(m, true) });
        return;
      }
      if (r.status !== 200) return setMessage({ kind: "error", text: friendlyError(r.status, r.json) });
      saveDraftLocal(m.id, null);
      const warnings: string[] = Array.isArray(r.json?.warnings) ? [...r.json.warnings] : [];
      if (r.json?.rating?.status === "skipped" && r.json.rating.reason) warnings.push(ratingReasonText(r.json.rating.reason));
      setMessage({ kind: "ok", text: warnings.length ? `Saved. ${warnings.join(" ")}` : "Saved." });
      setOpenId(null);
      await load();
    });
  }

  async function start(m: AdminMatch) {
    await guarded(`start:${m.id}`, async () => {
      const r = await post({ action: "start_match", match_id: m.id });
      if (r.status !== 200) return setMessage({ kind: "error", text: friendlyError(r.status, r.json) });
      await load();
    });
  }

  async function generateGroups(confirmWipe: boolean) {
    await guarded("groups", async () => {
      const r = await post({ action: "generate", ...(confirmWipe ? { confirm_wipe: true } : {}) });
      if (r.status === 409 && r.json?.code === "confirm_required") {
        setConfirm({ title: "Delete and start again?", body: String(r.json.error ?? "This deletes every match and group."), run: () => void generateGroups(true) });
        return;
      }
      if (r.status !== 200) return setMessage({ kind: "error", text: friendlyError(r.status, r.json) });
      setMessage({ kind: "ok", text: "Groups drawn and group matches created. Captains were told the bracket is live." });
      await load();
    });
  }

  async function generateKnockout(confirmWipe: boolean) {
    await guarded("knockout", async () => {
      const r = await post({ action: "generate_knockout", ...(confirmWipe ? { confirm_wipe: true } : {}) });
      if (r.status === 409 && r.json?.code === "confirm_required") {
        setConfirm({ title: "Delete and start again?", body: String(r.json.error ?? "This replaces the knockout."), run: () => void generateKnockout(true) });
        return;
      }
      if (r.status !== 200) return setMessage({ kind: "error", text: friendlyError(r.status, r.json) });
      setMessage({ kind: "ok", text: typeof r.json?.message === "string" ? r.json.message : "Knockout generated." });
      await load();
    });
  }

  async function finish() {
    await guarded("finish", async () => {
      const r = await post({ action: "finish_tournament" });
      if (r.status !== 200) return setMessage({ kind: "error", text: friendlyError(r.status, r.json) });
      setMessage({ kind: "ok", text: r.json?.already_finished ? "It was already finished." : "Finished. The tournament is now off for players." });
      await load();
    });
  }

  function setGoal(i: number, patch: Partial<GoalDraft>) {
    setDraft((d) => (d ? { ...d, goals: d.goals.map((g, k) => (k === i ? { ...g, ...patch } : g)) } : d));
  }

  return (
    <div className="mx-auto max-w-3xl space-y-5 pb-24">
      <div>
        <h1 className="font-serif text-h2 font-bold text-ink">Scoring</h1>
        <p className="text-small text-muted">Enter scores from a phone or laptop. It uses the same rules as the app.</p>
      </div>

      {!isReady || (!token && !loadError) ? <p className="text-small text-muted">Loading…</p> : null}
      {loadError ? <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small text-ink">{loadError}</p> : null}

      <label className="block text-small font-semibold text-ink">
        Tournament
        <select className="mt-1 block min-h-[48px] w-full rounded-button border border-line bg-card px-3 text-ink" value={tid} onChange={(e) => setTid(e.target.value)}>
          {tournaments.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
              {t.is_active ? " (live)" : ""}
            </option>
          ))}
        </select>
      </label>

      {message ? (
        <p role={message.kind === "error" ? "alert" : "status"} className={`rounded-card border p-3 text-small text-ink ${message.kind === "error" ? "border-warning bg-card" : "border-line bg-overlay-subtle"}`}>
          {message.text}
        </p>
      ) : null}

      {confirm ? (
        <div role="dialog" aria-modal="true" className="space-y-3 rounded-card border border-warning bg-card p-4">
          <h2 className="font-serif text-h3 font-bold text-ink">{confirm.title}</h2>
          <p className="text-small text-ink">{confirm.body}</p>
          <div className="flex gap-3">
            <button className={btnQuiet} onClick={() => setConfirm(null)}>
              Cancel
            </button>
            <button
              className={btnPrimary}
              disabled={busy !== null}
              onClick={() => {
                const run = confirm.run;
                setConfirm(null);
                run();
              }}
            >
              Yes, do it
            </button>
          </div>
        </div>
      ) : null}

      {data ? (
        <div className="flex flex-wrap gap-3">
          <button
            className={btnQuiet}
            disabled={busy !== null || data.tournament_status.finished}
            onClick={() => setConfirm({ title: "Generate groups?", body: "Teams are ranked by their players' average rating and drawn into groups so the strongest are spread out (one team from each pot per group). This creates all group stage matches and tells the captains the bracket is live.", run: () => void generateGroups(false) })}
          >
            {busy === "groups" ? "Working…" : "Generate groups"}
          </button>
          <button className={btnQuiet} disabled={busy !== null || data.tournament_status.finished} onClick={() => void generateKnockout(false)}>
            {busy === "knockout" ? "Working…" : "Generate knockout"}
          </button>
          <button
            className={btnQuiet}
            disabled={busy !== null || data.tournament_status.finished}
            onClick={() => setConfirm({ title: "Finish tournament?", body: "Players will no longer see this tournament on Home or in Events (the public page keeps the results for 24 hours). No notification is sent and nothing is refunded. Scores stay as they are.", run: () => void finish() })}
          >
            {data.tournament_status.finished ? "Finished" : "Finish tournament"}
          </button>
        </div>
      ) : null}

      {data ? (
        <ScheduleTools
          key={tid}
          tournamentId={tid}
          api={api}
          rule={data.tiebreak_rule}
          disabled={busy !== null || data.tournament_status.finished}
          onChanged={load}
          askConfirm={setConfirm}
          say={setMessage}
        />
      ) : null}

      {data?.rating_options ? (
        <SeasonPanel
          key={`season:${tid}`}
          tournamentId={tid}
          options={data.rating_options}
          api={api}
          disabled={busy !== null || data.tournament_status.finished}
          onChanged={load}
        />
      ) : null}

      {data ? <LiveLinkPanel key={`live:${tid}`} tournamentId={tid} /> : null}

      {data ? (
        <TeamReportsPanel
          key={`reports:${tid}`}
          tournamentId={tid}
          api={api}
          disabled={busy !== null || data.tournament_status.finished}
          onChanged={load}
          askConfirm={setConfirm}
          say={setMessage}
          onEnterOwn={(matchId) => {
            const m = data.matches.find((x) => x.id === matchId);
            if (!m) return;
            open(m);
            window.setTimeout(() => document.getElementById(`match-${matchId}`)?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
          }}
        />
      ) : null}

      {data && sections.length > 0 ? (
        <section aria-label="Field planner" className="space-y-2 rounded-card border border-line bg-overlay-subtle p-3">
          <h2 className="font-serif text-h3 font-bold text-ink">Fields</h2>
          <p className="text-small text-ink">
            {plan.unscoredTotal} {plan.unscoredTotal === 1 ? "match" : "matches"} left to score. {plan.live.length} on a field now.
          </p>
          <ul className="space-y-1 text-small text-ink">
            {plan.perGroup.map((g) => (
              <li key={g.group}>
                <span className="font-semibold">Group {g.group}:</span> {g.unscored} left.{" "}
                {g.next ? `Next: ${nameOf(g.next.team_a_id)} vs ${nameOf(g.next.team_b_id)}` : "No match waiting."}
              </li>
            ))}
          </ul>
          {plan.startNow.length ? (
            <div>
              <p className="text-small font-semibold text-ink">Can start now, with no team on two fields:</p>
              <ul className="text-small text-ink">
                {plan.startNow.map((m) => (
                  <li key={m.id}>
                    {m.group_name ? `Group ${m.group_name}, ` : ""}
                    {nameOf(m.team_a_id)} vs {nameOf(m.team_b_id)}
                  </li>
                ))}
              </ul>
            </div>
          ) : (
            <p className="text-small text-muted">Nothing new can start right now.</p>
          )}
        </section>
      ) : null}

      {data && sections.length === 0 ? <p className="text-small text-muted">No matches yet. Press Generate groups, or import a schedule.</p> : null}

      {data ? <StandingsPanel standings={data.standings ?? []} ranked={data.standings_ranked ?? []} matches={data.matches ?? []} names={teamName} rule={data.tiebreak_rule ?? "standard"} /> : null}

      {sections.map((s) => (
        <section key={s.key} className="space-y-3">
          <h2 className="font-serif text-h3 font-bold text-ink">{s.title}</h2>
          {s.rounds.map((r) => (
            <div key={`${s.key}:${r.label}`} className="space-y-2">
              <h3 className="text-small font-semibold text-muted">{r.label}</h3>
              <ul className="space-y-2">
                {r.matches.map((m) => {
                  const isOpen = openId === m.id && draft;
                  const scorable = !m.is_bye && !!m.team_a_id && !!m.team_b_id;
                  const a = draft ? parseScore(draft.scoreA) : null;
                  const b = draft ? parseScore(draft.scoreB) : null;
                  const pens = needsPenaltyWinner(m.stage, a, b);
                  const players = (data?.roster_players ?? []).filter((p) => p.team_id === m.team_a_id || p.team_id === m.team_b_id);
                  return (
                    <li key={m.id} id={`match-${m.id}`} className="rounded-card border border-line bg-card p-3">
                      <div className="mb-2 flex items-center justify-between">
                        <Marker m={m} />
                        <span className="text-caption text-muted">
                          {matchPlace(m) ? `${matchPlace(m)} · ` : ""}#{m.match_number}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2 text-small text-ink">
                        <span className="min-w-0 flex-1 text-right font-semibold">{nameOf(m.team_a_id)}</span>
                        <span className="min-w-[4rem] text-center font-serif text-h3 font-bold">{m.score_a === null ? "vs" : `${m.score_a} - ${m.score_b}`}</span>
                        <span className="min-w-0 flex-1 font-semibold">{m.is_bye ? "Bye" : nameOf(m.team_b_id)}</span>
                      </div>
                      {scorable && !isOpen ? (
                        <div className="mt-3 flex flex-wrap gap-2">
                          {!m.completed_at && !m.started_at ? (
                            <button className={btnQuiet} disabled={busy !== null} onClick={() => void start(m)}>
                              {busy === `start:${m.id}` ? "Starting…" : "Start match"}
                            </button>
                          ) : null}
                          <button className={btnPrimary} disabled={busy !== null} onClick={() => open(m)}>
                            {m.completed_at ? "Edit score" : "Enter score"}
                          </button>
                        </div>
                      ) : null}
                      {isOpen && draft ? (
                        <div className="mt-3 space-y-3 border-t border-line pt-3">
                          <div className="flex items-center justify-center gap-3">
                            <input aria-label={`${nameOf(m.team_a_id)} goals`} className={input} inputMode="numeric" value={draft.scoreA} onChange={(e) => setDraft({ ...draft, scoreA: e.target.value })} />
                            <span className="text-ink">-</span>
                            <input aria-label={`${nameOf(m.team_b_id)} goals`} className={input} inputMode="numeric" value={draft.scoreB} onChange={(e) => setDraft({ ...draft, scoreB: e.target.value })} />
                          </div>
                          {pens ? (
                            <fieldset className="space-y-2">
                              <legend className="text-small font-semibold text-ink">Level after the match. Who won on penalties?</legend>
                              {[m.team_a_id, m.team_b_id].map((id) => (
                                <label key={id} className="flex min-h-[48px] items-center gap-3 rounded-button border border-line px-3 text-small text-ink">
                                  <input type="radio" name={`pens-${m.id}`} checked={draft.penaltyWinner === id} onChange={() => setDraft({ ...draft, penaltyWinner: id })} />
                                  {nameOf(id)}
                                </label>
                              ))}
                            </fieldset>
                          ) : null}
                          <div className="space-y-2">
                            <p className="text-small font-semibold text-ink">Goal scorers (optional)</p>
                            {draft.goals.map((g, i) => (
                              <div key={i} className="grid grid-cols-2 gap-2 rounded-button border border-line p-2">
                                <select className="min-h-[48px] rounded-button border border-line bg-card px-2 text-small text-ink" value={g.team_id} onChange={(e) => setGoal(i, { team_id: e.target.value, scorer_name: "" })}>
                                  <option value={m.team_a_id ?? ""}>{nameOf(m.team_a_id)}</option>
                                  <option value={m.team_b_id ?? ""}>{nameOf(m.team_b_id)}</option>
                                </select>
                                <select className="min-h-[48px] rounded-button border border-line bg-card px-2 text-small text-ink" value={g.scorer_name} onChange={(e) => setGoal(i, { scorer_name: e.target.value })}>
                                  <option value="">Who scored?</option>
                                  {players.filter((p) => p.team_id === g.team_id).map((p) => (
                                    <option key={p.name} value={p.name}>
                                      {p.name}
                                    </option>
                                  ))}
                                </select>
                                <input aria-label="Minute" placeholder="Minute" inputMode="numeric" className="min-h-[48px] rounded-button border border-line bg-card px-2 text-small text-ink" value={g.minute} onChange={(e) => setGoal(i, { minute: e.target.value })} />
                                <div className="flex items-center justify-between gap-2">
                                  <label className="flex items-center gap-2 text-small text-ink">
                                    <input type="checkbox" checked={g.is_own_goal} onChange={(e) => setGoal(i, { is_own_goal: e.target.checked })} /> Own goal
                                  </label>
                                  <button className="min-h-[48px] px-2 text-small font-semibold text-ink" onClick={() => setDraft({ ...draft, goals: draft.goals.filter((_, k) => k !== i) })}>
                                    Remove
                                  </button>
                                </div>
                              </div>
                            ))}
                            <button className={btnQuiet} onClick={() => setDraft({ ...draft, goals: [...draft.goals, { team_id: m.team_a_id ?? "", scorer_name: "", minute: "", is_own_goal: false }] })}>
                              Add goal scorer
                            </button>
                          </div>
                          <div className="flex gap-3">
                            <button className={btnQuiet} disabled={busy !== null} onClick={() => setOpenId(null)}>
                              Close
                            </button>
                            <button className={btnPrimary} disabled={busy !== null} onClick={() => void save(m, false)}>
                              {busy === `save:${m.id}` ? "Saving…" : "Save score"}
                            </button>
                          </div>
                        </div>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}
