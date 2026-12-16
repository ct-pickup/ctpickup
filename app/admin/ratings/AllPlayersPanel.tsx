"use client";

import { useEffect, useRef, useState } from "react";
import { formatStars, parseRatingInput } from "@/lib/ratings/starScale";
import type { AllPlayer } from "@/lib/ratings/allPlayers";
import RatingRow, { type RowState } from "./RatingRow";

type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<{ status: number; json: Record<string, unknown> | null }>;

const API = "/api/admin/ratings";
const btnQuiet = "inline-flex min-h-[48px] items-center justify-center rounded-button border border-line bg-overlay-subtle px-4 py-3 text-small font-semibold text-ink disabled:opacity-50";

/** "All players": find anybody by name or username and rate them with the same rows and the same save route as the team list. */
export default function AllPlayersPanel({ api }: { api: Api }) {
  const [q, setQ] = useState("");
  const [unratedOnly, setUnratedOnly] = useState(false);
  const [approvedOnly, setApprovedOnly] = useState(false);
  const [players, setPlayers] = useState<AllPlayer[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const inputs = useRef<Record<string, HTMLInputElement | null>>({});
  const busy = useRef<Set<string>>(new Set());
  const latest = useRef(0);

  function query(offset: number) {
    return `${API}?scope=all&q=${encodeURIComponent(q.trim())}&offset=${offset}${unratedOnly ? "&unrated=1" : ""}${approvedOnly ? "&approved=1" : ""}`;
  }

  // a new search starts after a short pause in typing; an older answer never replaces a newer one
  useEffect(() => {
    const id = ++latest.current;
    const t = setTimeout(() => {
      setLoading(true);
      void api("GET", query(0)).then((r) => {
        if (id !== latest.current) return;
        setLoading(false);
        if (r.status !== 200) return setError(r.status === 0 ? "No connection. Check it and try again." : String(r.json?.error ?? "The search did not work. Try again."));
        setError(null);
        setPlayers((r.json?.players ?? []) as AllPlayer[]);
        setNext((r.json?.next_offset ?? null) as number | null);
        setRows({});
      });
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, unratedOnly, approvedOnly, api]);

  async function more() {
    if (next == null || loading) return;
    const id = latest.current;
    setLoading(true);
    const r = await api("GET", query(next));
    if (id !== latest.current) return;
    setLoading(false);
    if (r.status !== 200) return setError(String(r.json?.error ?? "The next page did not load. Try again."));
    setPlayers((p) => [...p, ...((r.json?.players ?? []) as AllPlayer[]).filter((x) => !p.some((y) => y.user_id === x.user_id))]);
    setNext((r.json?.next_offset ?? null) as number | null);
  }

  async function save(p: AllPlayer, text: string, focusNext: boolean) {
    if (busy.current.has(p.user_id)) return;
    const parsed = parseRatingInput(text);
    if (!parsed.ok) return setRows((s) => ({ ...s, [p.user_id]: { text, status: "error", message: parsed.message } }));
    busy.current.add(p.user_id);
    setRows((s) => ({ ...s, [p.user_id]: { text, status: "saving" } }));
    // the same route and the same function as the team list: no second way to rate
    const r = await api("POST", API, { user_id: p.user_id, rating: parsed.value, tournament_id: null });
    busy.current.delete(p.user_id);
    if (r.status !== 200 || !r.json?.ok) {
      const msg = r.status === 0 ? "No connection. Your number is still here. Press Enter again." : String(r.json?.error ?? "That did not save. Try again.");
      return setRows((s) => ({ ...s, [p.user_id]: { text, status: "error", message: msg } }));
    }
    const rating = Number(r.json.rating);
    const previous = r.json.previous == null ? null : Number(r.json.previous);
    setRows((s) => ({ ...s, [p.user_id]: { text: formatStars(rating), status: "saved", previous, message: typeof r.json?.note === "string" ? r.json.note : undefined } }));
    // the row stays on screen until the next search, so the list does not jump under your thumb
    setPlayers((list) => list.map((x) => (x.user_id === p.user_id ? { ...x, rating, rated: true, manual: true } : x)));
    if (focusNext) {
      const idx = players.findIndex((x) => x.user_id === p.user_id);
      const nxt = players[idx + 1];
      if (nxt) inputs.current[nxt.user_id]?.focus();
    }
  }

  return (
    <section aria-label="All players" className="space-y-4">
      <input
        type="search"
        inputMode="search"
        placeholder="Search by name or username"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        className="min-h-[48px] w-full rounded-button border border-line bg-card px-3 text-ink"
      />
      <div className="flex flex-wrap gap-x-5">
        <label className="flex min-h-[48px] items-center gap-2 text-small text-ink">
          <input type="checkbox" className="h-6 w-6" checked={unratedOnly} onChange={(e) => setUnratedOnly(e.target.checked)} />
          Show unrated only
        </label>
        <label className="flex min-h-[48px] items-center gap-2 text-small text-ink">
          <input type="checkbox" className="h-6 w-6" checked={approvedOnly} onChange={(e) => setApprovedOnly(e.target.checked)} />
          Approved players only
        </label>
      </div>
      {error ? <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small text-ink">{error}</p> : null}
      {!loading && !error && players.length === 0 ? <p className="text-small text-muted">No players found.</p> : null}
      <ul className="space-y-2">
        {players.map((p) => (
          <RatingRow
            key={p.user_id}
            name={p.name}
            rating={p.rating}
            rated={p.rated}
            state={rows[p.user_id]}
            registerInput={(el) => {
              inputs.current[p.user_id] = el;
            }}
            onChange={(text) => setRows((s) => ({ ...s, [p.user_id]: { text, status: "idle" } }))}
            onEnter={() => void save(p, rows[p.user_id]?.text ?? "", true)}
            onUndo={(prev) => void save(p, formatStars(prev), false)}
          />
        ))}
      </ul>
      {loading ? <p className="text-small text-muted">Searching…</p> : null}
      {next != null && !loading ? (
        <button className={btnQuiet} onClick={() => void more()}>
          Show more players
        </button>
      ) : null}
    </section>
  );
}
