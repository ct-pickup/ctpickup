"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useSupabaseBrowser } from "@/lib/supabase/useSupabaseBrowser";
import { addPlayerSuccess, addTeamSuccess, describeReply, removeConfirmText, removeSuccess, type ToolResult } from "@/lib/tournament/teamToolsMessages";
import type { PanelTeam, PlayerHit } from "@/lib/tournament/adminTeamRoster";
import { STATUS_LABEL, addButtonLabel, type Candidate, type PasteApplyResult, type PastePreview } from "@/lib/tournament/pasteRoster";

const API = "/api/admin/tournaments/team-tools";
const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";
const btnPrimary = `${btn} bg-pitch text-on-pitch`;
const btnQuiet = `${btn} border border-line bg-overlay-subtle text-ink`;
const field = "min-h-[48px] w-full rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink";

type Choice = { id: string; title: string };

function PlayerPicker({ onPick, search, picked, onClear }: { onPick: (p: PlayerHit) => void; search: (q: string) => Promise<PlayerHit[] | null>; picked: PlayerHit | null; onClear: () => void }) {
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<PlayerHit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const seq = useRef(0);
  useEffect(() => {
    const text = q.trim();
    if (text.length < 2) return;
    const mine = ++seq.current;
    const t = setTimeout(() => {
      void search(text).then((r) => {
        if (mine !== seq.current) return;
        setFailed(r === null);
        setHits(r);
      });
    }, 250);
    return () => clearTimeout(t);
  }, [q, search]);
  const searching = q.trim().length >= 2;
  if (picked) {
    return (
      <div className="flex items-center justify-between gap-2 rounded-button border border-line bg-overlay-subtle px-3 py-2 text-small text-ink">
        <span>{picked.name}</span>
        <button type="button" onClick={onClear} className="min-h-[48px] px-2 text-caption font-semibold text-ink underline">Change</button>
      </div>
    );
  }
  return (
    <div className="space-y-2">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a name or username" autoComplete="off" className={field} aria-label="Find a player" />
      {searching && failed ? <p className="text-small text-coral-text">The search did not work. Try again in a moment.</p> : null}
      {searching && hits && hits.length === 0 && !failed ? <p className="text-small text-muted">No player found. Try fewer letters.</p> : null}
      {searching ? hits?.map((h) => (
        <button key={h.user_id} type="button" onClick={() => onPick(h)} className="flex min-h-[48px] w-full items-center justify-between gap-2 rounded-button border border-line bg-card px-3 py-2 text-left text-small text-ink">
          <span>{h.name}</span>
          {h.team ? <span className="text-caption text-muted">On {h.team}</span> : null}
        </button>
      )) : null}
    </div>
  );
}

export default function TeamTools({ tournaments, defaultId }: { tournaments: Choice[]; defaultId: string }) {
  const { supabase } = useSupabaseBrowser();
  const [token, setToken] = useState<string | null>(null);
  const [tid, setTid] = useState(defaultId || tournaments[0]?.id || "");
  const [teams, setTeams] = useState<PanelTeam[] | null>(null);
  const [full, setFull] = useState(false);
  const [max, setMax] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [result, setResult] = useState<ToolResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  // add team
  const [captain, setCaptain] = useState<PlayerHit | null>(null);
  const [teamName, setTeamName] = useState("");
  const [captainName, setCaptainName] = useState("");
  // per team
  const [addingTo, setAddingTo] = useState<string | null>(null);
  const [player, setPlayer] = useState<PlayerHit | null>(null);
  // paste roster
  const [pasteText, setPasteText] = useState("");
  const [preview, setPreview] = useState<PastePreview | null>(null);
  const [picks, setPicks] = useState<Record<string, string>>({});
  const [applied, setApplied] = useState<PasteApplyResult[] | null>(null);
  const [removing, setRemoving] = useState<{ captain_id: string; user_id: string; name: string; team: string } | null>(null);

  useEffect(() => {
    if (!supabase) return;
    void supabase.auth.getSession().then((s) => setToken(s.data.session?.access_token ?? null));
  }, [supabase]);

  const api = useCallback(
    async (method: "GET" | "POST", url: string, body?: unknown) => {
      try {
        const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token ?? ""}`, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined, cache: "no-store" });
        return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
      } catch {
        return { status: 0, json: null };
      }
    },
    [token],
  );

  useEffect(() => {
    if (!token || !tid) return;
    void api("GET", `${API}?tournament_id=${encodeURIComponent(tid)}`).then((r) => {
      if (r.status !== 200) {
        setTeams(null);
        return setLoadError(describeReply(r, "").message);
      }
      setLoadError(null);
      setTeams((r.json?.teams ?? []) as PanelTeam[]);
      setFull(r.json?.full === true);
      setMax(typeof r.json?.max === "number" ? r.json.max : null);
    });
  }, [api, tid, token, reload]);

  const search = useCallback(
    async (q: string) => {
      const r = await api("GET", `${API}?tournament_id=${encodeURIComponent(tid)}&q=${encodeURIComponent(q)}`);
      if (r.status !== 200) return null;
      return (r.json?.players ?? []) as PlayerHit[];
    },
    [api, tid],
  );

  async function run(body: Record<string, unknown>, success: string, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setResult(null);
    const r = await api("POST", API, body);
    const out = describeReply(r, success);
    setResult(out);
    setBusy(false);
    if (out.ok) {
      after?.();
      setReload((n) => n + 1);
    }
  }

  async function previewPaste(nextPicks: Record<string, string>) {
    if (busy) return;
    setBusy(true);
    setResult(null);
    setApplied(null);
    const r = await api("POST", API, { action: "paste_roster_preview", tournament_id: tid, text: pasteText, picks: nextPicks });
    setBusy(false);
    if (r.status === 200 && r.json?.ok === true) {
      setPreview(r.json.preview as PastePreview);
      setPicks(nextPicks);
    } else {
      setPreview(null);
      setResult(describeReply(r, ""));
    }
  }

  async function applyPaste() {
    if (busy || !preview || preview.will_add === 0) return;
    setBusy(true);
    setResult(null);
    const r = await api("POST", API, { action: "paste_roster_apply", tournament_id: tid, text: pasteText, picks });
    const out = describeReply(r, typeof r.json?.message === "string" ? r.json.message : "Done.");
    setResult(out);
    setBusy(false);
    if (out.ok) {
      setApplied((r.json?.results ?? []) as PasteApplyResult[]);
      setPreview(null);
      setPicks({});
      setReload((n) => n + 1);
    }
  }

  const pick = (line: number, c: Candidate) => void previewPaste({ ...picks, [String(line)]: c.user_id });

  return (
    <section id="team-tools" className="rounded-card border border-line bg-card p-5 space-y-4">
      <div>
        <h2 className="text-small font-semibold text-ink">Team tools</h2>
        <p className="mt-1 text-small text-muted">Add a team, add a player or remove a player yourself. Nobody is notified and nobody has to pay or accept. Every change is saved in the audit log.</p>
      </div>

      <label className="flex flex-col gap-1 text-small text-ink">Tournament
        <select value={tid} onChange={(e) => { setTid(e.target.value); setTeams(null); setAddingTo(null); setRemoving(null); setResult(null); setPreview(null); setPicks({}); setApplied(null); }} className={field}>
          {tournaments.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
        </select>
      </label>

      <div aria-live="polite">
        {result ? (
          <p role={result.ok ? "status" : "alert"} className={`rounded-button border px-3 py-2 text-small ${result.ok ? "border-line text-ink" : "border-coral text-coral-text"}`}>
            {result.ok ? "Done. " : "Not saved. "}{result.message}
          </p>
        ) : null}
        {loadError ? <p role="alert" className="text-small text-coral-text">{loadError}</p> : null}
      </div>

      <details className="rounded-button border border-line p-3">
        <summary className="min-h-[48px] cursor-pointer py-3 text-small font-semibold text-ink">Add a team for a captain</summary>
        <div className="mt-2 space-y-3">
          {full ? <p className="text-small text-coral-text">All {max} team places are taken by teams that paid. Raise the maximum number of teams first.</p> : null}
          <PlayerPicker search={search} picked={captain} onPick={(p) => setCaptain(p)} onClear={() => setCaptain(null)} />
          <label className="flex flex-col gap-1 text-small text-ink">Team name
            <input value={teamName} onChange={(e) => setTeamName(e.target.value)} className={field} />
          </label>
          <label className="flex flex-col gap-1 text-small text-ink">Captain name
            <input value={captainName} onChange={(e) => setCaptainName(e.target.value)} placeholder="Full name" className={field} />
          </label>
          <button
            type="button"
            disabled={busy || !captain || teamName.trim().length < 2 || captainName.trim().length < 2}
            onClick={() => captain && void run({ action: "add_team", tournament_id: tid, user_id: captain.user_id, team_name: teamName, captain_name: captainName }, addTeamSuccess(teamName.trim()), () => { setCaptain(null); setTeamName(""); setCaptainName(""); })}
            className={btnPrimary}
          >
            {busy ? "Saving..." : "Add team"}
          </button>
        </div>
      </details>

      <details className="rounded-button border border-line p-3">
        <summary className="min-h-[48px] cursor-pointer py-3 text-small font-semibold text-ink">Paste roster</summary>
        <div className="mt-2 space-y-3">
          <p className="text-small text-muted">Paste a team name on its own line, then one player per line, then the next team. Team names must match exactly. You see a preview first and nothing is saved until you tap Add.</p>
          <textarea value={pasteText} onChange={(e) => { setPasteText(e.target.value); setPreview(null); setApplied(null); }} rows={10} placeholder={"Team name\nFirst Last\nFirst Last"} aria-label="Roster text" className={`${field} font-mono`} />
          <button type="button" disabled={busy || pasteText.trim().length < 3} onClick={() => void previewPaste({})} className={btnPrimary}>{busy && !preview ? "Checking..." : "Preview"}</button>
          {preview ? (
            <div className="space-y-3">
              {preview.unknown_teams.length ? (
                <p role="alert" className="text-small text-coral-text">No team is named {preview.unknown_teams.map((n) => `"${n}"`).join(", ")}. The teams here are: {preview.available_teams.join(", ") || "none yet"}.</p>
              ) : null}
              <ul className="space-y-2">
                {preview.rows.map((r) => (
                  <li key={r.line} className="rounded-button border border-line p-3 text-small text-ink">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{r.name ?? r.typed} <span className="text-muted">on {r.team}</span></span>
                      <span className={`font-semibold ${r.status === "will_add" ? "text-ink" : r.status === "already_on_team" || r.status === "listed_twice" ? "text-muted" : "text-coral-text"}`}>{STATUS_LABEL[r.status]}</span>
                    </div>
                    {r.username ? <div className="text-caption text-muted">@{r.username}</div> : null}
                    {r.status === "other_team" ? <div className="text-caption text-muted">Already on {r.other_team}. Not added.</div> : null}
                    {r.note && r.status !== "other_team" ? <div className="text-caption text-muted">{r.note}</div> : null}
                    {[...(r.candidates ?? []), ...(r.suggestions ?? [])].length ? (
                      <div className="mt-2 space-y-2">
                        <div className="text-caption text-muted">{r.candidates?.length ? "Tap the right account:" : "Similar accounts. Tap one to use it:"}</div>
                        {[...(r.candidates ?? []), ...(r.suggestions ?? [])].map((c) => (
                          <button key={c.user_id} type="button" disabled={busy} onClick={() => pick(r.line, c)} className="flex min-h-[48px] w-full items-center justify-between gap-2 rounded-button border border-line bg-card px-3 py-2 text-left text-small text-ink">
                            <span>{c.name}</span>
                            <span className="text-caption text-muted">@{c.username}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </li>
                ))}
              </ul>
              <button type="button" disabled={busy || preview.will_add === 0} onClick={() => void applyPaste()} className={btnPrimary}>{busy ? "Saving..." : addButtonLabel(preview.will_add)}</button>
            </div>
          ) : null}
          {applied && applied.some((a) => a.outcome === "failed") ? (
            <ul className="space-y-1 text-small text-coral-text">
              {applied.filter((a) => a.outcome === "failed").map((a) => <li key={a.line}>{a.name} on {a.team}: {a.message}</li>)}
            </ul>
          ) : null}
        </div>
      </details>

      <div className="space-y-2">
        <div className="text-small font-semibold text-ink">Teams and rosters</div>
        {teams === null && !loadError ? <p className="text-small text-muted">Loading...</p> : null}
        {teams && teams.length === 0 ? <p className="text-small text-muted">No teams in this tournament yet.</p> : null}
        {teams?.map((t) => (
          <details key={t.captain_id} className="rounded-button border border-line p-3">
            <summary className="min-h-[48px] cursor-pointer py-3 text-small font-semibold text-ink">
              {t.team_name} <span className="font-normal text-muted">· {t.players} of {t.cap} players · {t.closed ? "closed" : t.paid ? "paid" : t.approved ? "approved, not paid" : "waiting for approval"}</span>
            </summary>
            <ul className="mt-2 space-y-2">
              {t.members.map((m) => (
                <li key={m.user_id} className="flex items-center justify-between gap-2 text-small text-ink">
                  <span>{m.name}{m.is_captain ? " (captain)" : m.status === "invited" ? " (invited)" : ""}</span>
                  {m.is_captain ? null : (
                    <button type="button" disabled={busy} onClick={() => { setRemoving({ captain_id: t.captain_id, user_id: m.user_id, name: m.name, team: t.team_name }); setResult(null); }} className={btnQuiet}>Remove</button>
                  )}
                </li>
              ))}
            </ul>
            {removing && removing.captain_id === t.captain_id ? (
              <div role="alertdialog" aria-label="Confirm remove" className="mt-3 space-y-2 rounded-button border border-warning p-3">
                <p className="text-small text-ink">{removeConfirmText(removing.name, removing.team)}</p>
                <div className="flex gap-2">
                  <button type="button" onClick={() => setRemoving(null)} className={btnQuiet}>Cancel</button>
                  <button type="button" disabled={busy} onClick={() => void run({ action: "remove_player", captain_id: removing.captain_id, user_id: removing.user_id }, removeSuccess(removing.name, removing.team), () => setRemoving(null))} className={btnPrimary}>{busy ? "Saving..." : "Remove"}</button>
                </div>
              </div>
            ) : null}
            {t.closed ? null : addingTo === t.captain_id ? (
              <div className="mt-3 space-y-2">
                <PlayerPicker search={search} picked={player} onPick={setPlayer} onClear={() => setPlayer(null)} />
                <div className="flex gap-2">
                  <button type="button" onClick={() => { setAddingTo(null); setPlayer(null); }} className={btnQuiet}>Cancel</button>
                  <button type="button" disabled={busy || !player} onClick={() => player && void run({ action: "add_player", captain_id: t.captain_id, user_id: player.user_id }, addPlayerSuccess(player.name, t.team_name), () => { setAddingTo(null); setPlayer(null); })} className={btnPrimary}>{busy ? "Saving..." : "Add player"}</button>
                </div>
              </div>
            ) : (
              <button type="button" onClick={() => { setAddingTo(t.captain_id); setPlayer(null); setResult(null); }} className={`${btnQuiet} mt-3`}>Add a player</button>
            )}
          </details>
        ))}
      </div>
    </section>
  );
}
