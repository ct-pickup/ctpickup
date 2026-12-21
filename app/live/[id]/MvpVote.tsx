"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { LiveMatch } from "@/lib/tournament/liveBoard";
import { matchIsMvpVotable, mvpRowState, parseMvpResponse, votesLabel, type MvpInfo } from "@/lib/tournament/mvpWeb";
import { trySupabaseBrowser } from "@/lib/supabase/client";

/**
 * Match MVP voting on the live page, the same rules as the app. Signed-out visitors see nothing here (the page shows one sign-in note
 * at the top). A signed-in player sees "Vote MVP" only when the server says they may vote on this match: captains and accepted players
 * of the two teams, once a score exists, one vote each. The server decides; this file never guesses eligibility.
 */

/** The signed-in player's access token, null when signed out, undefined while it is still being read. */
export const LiveAuthContext = createContext<string | null | undefined>(undefined);

/** Reads the browser session once and keeps it fresh. Safe when sign-in is not configured: it just stays signed out. */
export function useLiveToken(): string | null | undefined {
  const [token, setToken] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    const supabase = trySupabaseBrowser();
    if (!supabase) {
      setToken(null);
      return;
    }
    let alive = true;
    void supabase.auth
      .getSession()
      .then(({ data }) => {
        if (alive) setToken(data.session?.access_token ?? null);
      })
      .catch(() => {
        if (alive) setToken(null);
      });
    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (alive) setToken(session?.access_token ?? null);
    });
    return () => {
      alive = false;
      sub.subscription.unsubscribe();
    };
  }, []);
  return token;
}

const API = "/api/tournament/mvp-vote";
const btn = "min-h-[44px] rounded-button border px-4 text-small font-semibold";

export default function MvpVote({ match }: { match: LiveMatch }) {
  const token = useContext(LiveAuthContext);
  const [info, setInfo] = useState<MvpInfo | null>(null);
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const votable = matchIsMvpVotable(match);
  const scoreKey = `${match.score_a}-${match.score_b}`;

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const res = await fetch(`${API}?match_id=${encodeURIComponent(match.id)}`, {
        headers: { authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const json = (await res.json().catch(() => null)) as unknown;
      if (res.ok) setInfo(parseMvpResponse(json));
    } catch {
      /* keep what is on screen; the next refresh tries again */
    }
  }, [token, match.id]);

  useEffect(() => {
    if (votable && token) void load();
  }, [votable, token, scoreKey, load]);

  if (!votable || !token || !info) return null;
  const state = mvpRowState(info);

  async function submit() {
    if (!picked || !token) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(API, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ match_id: match.id, voted_for_name: picked }),
      });
      if (!res.ok) {
        setError("Your vote could not be saved. Try again.");
        return;
      }
      setOpen(false);
      setPicked(null);
      await load();
    } catch {
      setError("Your vote could not be saved. Try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-2 border-t border-line pt-2">
      {state.kind === "vote" ? (
        open ? (
          <div className="space-y-2">
            <p className="text-small font-semibold text-ink">Pick match MVP</p>
            <p className="text-small text-muted">Tap a name to select. Tap again to clear.</p>
            <ul className="max-h-64 space-y-1.5 overflow-y-auto">
              {info.eligible_players.map((name) => {
                const on = picked === name;
                return (
                  <li key={name}>
                    <button
                      type="button"
                      onClick={() => setPicked((p) => (p === name ? null : name))}
                      aria-pressed={on}
                      className={`flex min-h-[44px] w-full items-center justify-between rounded-button border px-3 text-left text-body font-semibold ${on ? "border-pitch bg-pitch text-on-pitch" : "border-line bg-card text-ink"}`}
                    >
                      <span className="truncate">{name}</span>
                      {on ? <span aria-hidden>✓</span> : null}
                    </button>
                  </li>
                );
              })}
            </ul>
            {error ? <p className="text-small text-error">{error}</p> : null}
            <div className="flex gap-2">
              <button type="button" disabled={!picked || busy} onClick={() => void submit()} className={`${btn} flex-1 border-pitch bg-pitch text-on-pitch disabled:opacity-50`}>
                {busy ? "Saving..." : "Submit Vote"}
              </button>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  setPicked(null);
                  setError(null);
                }}
                className={`${btn} border-line bg-card text-ink`}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={() => setOpen(true)} className={`${btn} border-pitch bg-pitch text-on-pitch`}>
            Vote MVP ★
          </button>
        )
      ) : state.kind === "voted" ? (
        <p className="text-small text-ink">
          You voted for {state.name}.{state.top ? ` MVP so far: ${state.top.name} (${votesLabel(state.top.votes)}).` : ""}
        </p>
      ) : state.kind === "result" ? (
        <p className="text-small font-semibold text-ink">
          MVP: {state.top.name} ★ ({votesLabel(state.top.votes)})
        </p>
      ) : (
        <p className="text-small text-muted">No MVP votes yet</p>
      )}
    </div>
  );
}
