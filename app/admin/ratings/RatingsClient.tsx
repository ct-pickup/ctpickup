"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSupabaseBrowser } from "@/lib/supabase/useSupabaseBrowser";
import { ratedLine, visiblePlayers } from "@/lib/ratings/ratingsPageHelpers";
import { formatStars } from "@/lib/ratings/starScale";
import RatingRow from "./RatingRow";
import { useRowSaver } from "./useRowSaver";
import { useVerifier } from "./useVerifier";
import { canMarkElite } from "@/lib/ratings/eligibility";
import { ratingWarning } from "@/lib/ratings/ratingWarning";
import AllPlayersPanel from "./AllPlayersPanel";
import type { Board, BoardPlayer, TournamentChoice } from "@/lib/ratings/adminSetRating";


const API = "/api/admin/ratings";
const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";
const btnQuiet = `${btn} border border-line bg-overlay-subtle text-ink`;

export default function RatingsClient() {
  const { supabase, isReady } = useSupabaseBrowser();
  const [token, setToken] = useState<string | null>(null);
  const [tournaments, setTournaments] = useState<TournamentChoice[]>([]);
  const [tid, setTid] = useState("");
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<"teams" | "all">("teams");
  const [search, setSearch] = useState("");
  const [unratedOnly, setUnratedOnly] = useState(false);
  const [justRated, setJustRated] = useState<Set<string>>(new Set());
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});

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
    if (!token) return;
    void api("GET", API).then((r) => {
      if (r.status !== 200) return setError(r.status === 403 || r.status === 401 ? "This account is not allowed to rate players." : "The tournaments did not load. Reload the page.");
      setTournaments((r.json?.tournaments ?? []) as TournamentChoice[]);
      setTid(String(r.json?.default_id ?? ""));
    });
  }, [token, api]);

  const [reloadKey, setReloadKey] = useState(0);
  useEffect(() => {
    if (!tid || !token) return;
    void api("GET", `${API}?tournament_id=${encodeURIComponent(tid)}`).then((r) => {
      if (r.status !== 200) return setError("The players did not load. Check the connection and reload.");
      setError(null);
      setBoard(r.json as unknown as Board);
      resetRows();
      setJustRated(new Set());
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, tid, token, reloadKey]);

  const list = useMemo(() => visiblePlayers(board?.players ?? [], search, unratedOnly, justRated, (p) => p.user_id), [board, search, unratedOnly, justRated]);

  const listRef = useRef<BoardPlayer[]>([]);
  listRef.current = list;
  const saver = useRowSaver({
    api,
    url: API,
    current: (id) => listRef.current.find((x) => x.user_id === id)?.rating ?? null,
    tournamentId: () => tid,
    onSaved: (id, rating, extra) => {
      setJustRated((s) => new Set(s).add(id));
      setBoard((b) => (b ? { ...b, players: b.players.map((x) => (x.user_id === id ? { ...x, rating, rated: true, manual: true, ...(extra?.reliabilityRaised ? { star_cap: 5, star_cap_if_verified: 5 } : {}) } : x)), rated_count: b.players.filter((x) => x.rated || x.user_id === id).length } : b));
    },
    focusNext: (id) => {
      const l = listRef.current;
      const next = l[l.findIndex((x) => x.user_id === id) + 1];
      if (next) inputs.current[next.user_id]?.focus();
    },
  });
  const verifier = useVerifier({ api, onVerified: (id) => setBoard((b) => (b ? { ...b, players: b.players.map((x) => (x.user_id === id ? { ...x, verified: true, star_cap: x.star_cap_if_verified } : x)) } : b)) });
  const rows = saver.rows;
  const resetRows = saver.reset;

  return (
    <div className="mx-auto max-w-3xl space-y-5 pb-24">
      <div>
        <h1 className="font-serif text-h2 font-bold text-ink">Ratings</h1>
        <p className="text-small text-muted">Type a rating in stars, for example 3.5, and press Enter. It saves and moves to the next player.</p>
      </div>

      {!isReady || (!token && !error) ? <p className="text-small text-muted">Loading…</p> : null}
      {error ? <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small text-ink">{error}</p> : null}

      <div role="tablist" aria-label="Who to rate" className="flex gap-2">
        {([["teams", "Tournament teams"], ["all", "All players"]] as const).map(([k, label]) => (
          <button key={k} role="tab" aria-selected={tab === k} onClick={() => setTab(k)} className={`${btn} flex-1 ${tab === k ? "bg-pitch text-on-pitch" : "border border-line bg-overlay-subtle text-ink"}`}>
            {label}
          </button>
        ))}
      </div>

      {tab === "all" && token ? <AllPlayersPanel api={api} /> : null}

      <label className={`block text-small font-semibold text-ink ${tab === "all" ? "hidden" : ""}`}>
        Tournament
        <select className="mt-1 block min-h-[48px] w-full rounded-button border border-line bg-card px-3 text-ink" value={tid} onChange={(e) => setTid(e.target.value)}>
          {tournaments.map((t) => (
            <option key={t.id} value={t.id}>
              {t.title}
              {t.is_test ? " (test)" : ""}
              {t.is_active ? " (live)" : ""}
            </option>
          ))}
        </select>
      </label>

      {board && tab === "teams" ? (
        <>
          <p className="font-serif text-h3 font-bold text-ink" aria-live="polite">
            {ratedLine(board.players)}
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="search"
              inputMode="search"
              placeholder="Search a player or team"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="min-h-[48px] min-w-0 flex-1 rounded-button border border-line bg-card px-3 text-ink"
            />
            <label className="flex min-h-[48px] items-center gap-2 text-small text-ink">
              <input type="checkbox" className="h-6 w-6" checked={unratedOnly} onChange={(e) => setUnratedOnly(e.target.checked)} />
              Show unrated only
            </label>
          </div>

          {board.players.length === 0 ? <p className="text-small text-muted">No players on approved or paid teams yet.</p> : null}
          <ul className="space-y-2">
            {list.map((p) => (
              <RatingRow
                key={p.user_id}
                name={p.name}
                subtitle={p.team_name}
                rating={p.rating}
                rated={p.rated}
                state={rows[p.user_id]}
                registerInput={(el) => {
                  inputs.current[p.user_id] = el;
                }}
                onChange={(text) => saver.edit(p.user_id, text)}
                onEnter={() => void saver.enter(p.user_id)}
                onSave={() => void saver.button(p.user_id)}
                onBlur={() => void saver.blur(p.user_id)}
                onUndo={(prev) => void saver.undo(p.user_id, prev)}
                verified={p.verified}
                warning={ratingWarning(p)}
                verifyState={verifier.states[p.user_id]}
                verifyNote={verifier.notes[p.user_id]}
                onVerifyAsk={() => verifier.ask(p.user_id)}
                onVerifyCancel={() => verifier.cancel(p.user_id)}
                onVerifyConfirm={() => void verifier.confirm(p.user_id)}
                canElite={canMarkElite(p)}
                elite={saver.elite.has(p.user_id)}
                onEliteChange={(on) => saver.setElite(p.user_id, on)}
                onEliteConfirm={() => void saver.confirmElite(p.user_id)}
                onEliteCancel={() => saver.cancelElite(p.user_id)}
              />
            ))}
          </ul>

          <section aria-label="Team averages" className="space-y-2 rounded-card border border-line bg-overlay-subtle p-3">
            <h2 className="font-serif text-h3 font-bold text-ink">Team averages</h2>
            <ul className="space-y-1 text-small text-ink">
              {board.teams.map((t) => (
                <li key={t.team_id} className="flex justify-between gap-3">
                  <span className="truncate">{t.team_name}</span>
                  <span className="shrink-0">
                    {t.average != null ? `${formatStars(t.average)} stars` : "no average yet"} · {t.rated_players} of {t.players} rated
                  </span>
                </li>
              ))}
            </ul>
            <p className="text-small font-semibold text-ink">Rate everyone before Generate Groups. Averages freeze at the draw.</p>
          </section>
          <button className={btnQuiet} onClick={() => setReloadKey((k) => k + 1)}>
            Reload the list
          </button>
        </>
      ) : null}
    </div>
  );
}
