"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSupabaseBrowser } from "@/lib/supabase/useSupabaseBrowser";
import { formatStars, parseRatingInput } from "@/lib/ratings/starScale";
import { ratedLine, visiblePlayers } from "@/lib/ratings/ratingsPageHelpers";
import type { Board, BoardPlayer, TournamentChoice } from "@/lib/ratings/adminSetRating";

type RowState = { text: string; status: "idle" | "saving" | "saved" | "error"; message?: string; previous?: number | null };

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
  const [search, setSearch] = useState("");
  const [unratedOnly, setUnratedOnly] = useState(false);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [justRated, setJustRated] = useState<Set<string>>(new Set());
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const busy = useRef<Set<string>>(new Set());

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
      setRows({});
      setJustRated(new Set());
    });
  }, [api, tid, token, reloadKey]);

  const list = useMemo(() => visiblePlayers(board?.players ?? [], search, unratedOnly, justRated, (p) => p.user_id), [board, search, unratedOnly, justRated]);

  async function save(p: BoardPlayer, text: string, focusNext: boolean) {
    if (busy.current.has(p.user_id)) return;
    const parsed = parseRatingInput(text);
    if (!parsed.ok) return setRows((s) => ({ ...s, [p.user_id]: { text, status: "error", message: parsed.message } }));
    busy.current.add(p.user_id);
    setRows((s) => ({ ...s, [p.user_id]: { text, status: "saving" } }));
    const r = await api("POST", API, { user_id: p.user_id, rating: parsed.value, tournament_id: tid });
    busy.current.delete(p.user_id);
    if (r.status !== 200 || !r.json?.ok) {
      const msg = r.status === 0 ? "No connection. Your number is still here. Press Enter again." : String(r.json?.error ?? "That did not save. Try again.");
      return setRows((s) => ({ ...s, [p.user_id]: { text, status: "error", message: msg } }));
    }
    const rating = Number(r.json.rating);
    const previous = r.json.previous == null ? null : Number(r.json.previous);
    setRows((s) => ({ ...s, [p.user_id]: { text: formatStars(rating), status: "saved", previous, message: typeof r.json?.note === "string" ? r.json.note : undefined } }));
    setJustRated((s) => new Set(s).add(p.user_id));
    setBoard((b) => (b ? { ...b, players: b.players.map((x) => (x.user_id === p.user_id ? { ...x, rating, rated: true, manual: true } : x)), rated_count: b.players.filter((x) => x.rated || x.user_id === p.user_id).length } : b));
    if (focusNext) {
      const idx = list.findIndex((x) => x.user_id === p.user_id);
      const next = list[idx + 1];
      if (next) inputs.current[next.user_id]?.focus();
    }
  }

  return (
    <div className="mx-auto max-w-3xl space-y-5 pb-24">
      <div>
        <h1 className="font-serif text-h2 font-bold text-ink">Ratings</h1>
        <p className="text-small text-muted">Type a rating in stars, for example 3.5, and press Enter. It saves and moves to the next player.</p>
      </div>

      {!isReady || (!token && !error) ? <p className="text-small text-muted">Loading…</p> : null}
      {error ? <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small text-ink">{error}</p> : null}

      <label className="block text-small font-semibold text-ink">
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

      {board ? (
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
            {list.map((p) => {
              const st = rows[p.user_id];
              return (
                <li key={p.user_id} className="rounded-card border border-line bg-card p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="truncate text-small font-semibold text-ink">
                        {p.name}
                        {!p.rated ? <span className="ml-2 rounded-button border border-warning px-2 py-0.5 text-caption font-semibold text-ink">unrated</span> : null}
                      </p>
                      <p className="truncate text-caption text-muted">
                        {p.team_name} · now {p.rating != null ? formatStars(p.rating) : "none"}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <input
                        ref={(el) => {
                          inputs.current[p.user_id] = el;
                        }}
                        type="text"
                        inputMode="decimal"
                        enterKeyHint="next"
                        aria-label={`Rating for ${p.name}`}
                        placeholder="3.5"
                        value={st?.text ?? ""}
                        onChange={(e) => setRows((s) => ({ ...s, [p.user_id]: { text: e.target.value, status: "idle" } }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void save(p, st?.text ?? "", true);
                          }
                        }}
                        className="min-h-[48px] w-24 rounded-button border border-line bg-card px-3 text-center font-serif text-h3 font-bold text-ink"
                      />
                      <span aria-live="polite" className="w-6 text-center text-h3 text-ink">
                        {st?.status === "saving" ? "…" : st?.status === "saved" ? "✓" : ""}
                      </span>
                    </div>
                  </div>
                  {st?.status === "error" ? <p role="alert" className="mt-2 text-small text-ink">{st.message}</p> : null}
                  {st?.status === "saved" ? (
                    <p className="mt-2 text-small text-muted">
                      Saved{st.previous != null ? `. Before: ${formatStars(st.previous)}.` : "."} {st.message ?? ""}
                      {st.previous != null ? (
                        <button className="ml-2 min-h-[44px] font-semibold text-ink underline" onClick={() => void save(p, formatStars(st.previous!), false)}>
                          Undo
                        </button>
                      ) : null}
                    </p>
                  ) : null}
                </li>
              );
            })}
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
