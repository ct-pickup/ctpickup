"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { LiveBoard, LiveMatch, LiveStandingRow } from "@/lib/tournament/liveBoard";
import { anyLive, bracketRounds, gamesForTeam, nextGame, playoffTeamIds, slotsByTime, teamNames, type TeamGame } from "@/lib/tournament/liveView";
import { easternClock } from "@/lib/tournament/scoringUi";
import { liveSignInHref } from "@/lib/tournament/mvpWeb";
import MvpVote, { LiveAuthContext, useLiveToken } from "./MvpVote";

/**
 * The public live page for a tournament. No login: the link is the key. It re-reads the board every 15 seconds while the page is open and
 * visible, keeps the last good board on screen if a refresh fails, and remembers which team a phone picked.
 */

type Tab = "games" | "standings" | "bracket" | "scorers";
const TABS: { key: Tab; label: string }[] = [
  { key: "games", label: "My Games" },
  { key: "standings", label: "Standings" },
  { key: "bracket", label: "Bracket" },
  { key: "scorers", label: "Leaders" },
];
const REFRESH_MS = 15_000;

const card = "rounded-card border border-line bg-card";
const pill = "inline-flex items-center rounded-full border border-line bg-overlay-subtle px-3 py-1 text-small font-semibold text-ink";

const teamKey = (id: string) => `live-team:${id}`;
function readTeam(id: string): string | null {
  try {
    return localStorage.getItem(teamKey(id));
  } catch {
    return null;
  }
}
function writeTeam(id: string, teamId: string | null) {
  try {
    if (teamId) localStorage.setItem(teamKey(id), teamId);
    else localStorage.removeItem(teamKey(id));
  } catch {
    /* storage can be blocked: the pick just is not remembered */
  }
}

function dateLine(startAt: string | null): string {
  if (!startAt) return "";
  const d = new Date(startAt);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" }).format(d);
}

function LiveTag() {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-overlay-subtle px-2.5 py-1 text-small font-bold text-ink">
      <span aria-hidden className="inline-block h-2 w-2 rounded-full bg-error" />
      Live
    </span>
  );
}

function Score({ a, b }: { a: number | null; b: number | null }) {
  if (a == null || b == null) return null;
  return (
    <span className="font-serif text-h3 font-bold text-ink">
      {a}–{b}
    </span>
  );
}

function FieldDot({ n }: { n: number | null }) {
  if (!n) return null;
  return (
    <span className="flex shrink-0 flex-col items-center">
      <span className="text-[10px] font-bold uppercase tracking-wide text-muted">Field</span>
      <span className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-small font-bold text-card">{n}</span>
    </span>
  );
}

function GameRow({ g, highlight }: { g: TeamGame; highlight: boolean }) {
  const m = g.match;
  const tone = g.result === "W" ? "text-ink" : "text-muted";
  return (
    <li className={`${card} p-3 ${highlight ? "border-pitch" : ""}`}>
      <div className="flex items-center gap-3">
      <div className="w-16 shrink-0">
        <div className="font-serif text-h3 font-bold text-ink">{easternClock(m.scheduled_at) || "TBA"}</div>
        {g.status === "in_progress" ? <LiveTag /> : null}
      </div>
      <div className="min-w-0 flex-1">
        <span className="block text-small text-muted">{m.stage === "group" ? "vs" : `${m.stage === "final" ? "Final" : m.stage === "sf" ? "Semi-final" : "Quarter-final"} vs`}</span>
        <span className="block truncate text-body font-semibold text-ink">{g.opponent}</span>
      </div>
      {g.status === "final" || g.status === "in_progress" ? (
        <span className={`flex shrink-0 flex-col items-end ${tone}`}>
          <Score a={g.own} b={g.opp} />
          {g.result ? <span className="text-small font-bold">{g.result === "W" ? "Win" : g.result === "L" ? "Loss" : "Draw"}</span> : null}
        </span>
      ) : null}
      <FieldDot n={m.field_number} />
      </div>
      <MvpVote match={m} />
    </li>
  );
}

function TeamPicker({ board, onPick }: { board: LiveBoard; onPick: (id: string) => void }) {
  const teams = [...board.teams].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="space-y-3">
      <p className="text-body text-ink">Pick your team to see your games, times and fields.</p>
      <ul className="space-y-2">
        {teams.map((t) => (
          <li key={t.id}>
            <button type="button" onClick={() => onPick(t.id)} className="flex min-h-[52px] w-full items-center justify-between rounded-card border border-line bg-card px-4 py-3 text-left text-body font-semibold text-ink">
              <span className="truncate">{t.name}</span>
              <span aria-hidden className="text-muted">›</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AllGames({ board }: { board: LiveBoard }) {
  const names = teamNames(board);
  const slots = slotsByTime(board.matches);
  if (!slots.length) return <p className="text-body text-muted">No games are scheduled yet.</p>;
  return (
    <div className="space-y-4">
      {slots.map((s) => (
        <section key={s.key} className="space-y-2">
          <h3 className="font-serif text-h3 font-bold text-ink">{easternClock(s.at) || "Time to be announced"}</h3>
          <ul className="space-y-2">
            {s.matches.map((m: LiveMatch) => (
              <li key={m.id} className={`${card} p-3`}>
                <div className="flex items-center gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center justify-between gap-2 text-body font-semibold text-ink">
                    <span className="truncate">{(m.team_a_id && names.get(m.team_a_id)) || "To be decided"}</span>
                    <span>{m.score_a ?? ""}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-body font-semibold text-ink">
                    <span className="truncate">{(m.team_b_id && names.get(m.team_b_id)) || "To be decided"}</span>
                    <span>{m.score_b ?? ""}</span>
                  </div>
                </div>
                {m.status === "in_progress" ? <LiveTag /> : null}
                <FieldDot n={m.field_number} />
                </div>
                <MvpVote match={m} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function GamesTab({ id, board }: { id: string; board: LiveBoard }) {
  // This tab only renders after the board has loaded in the browser, so reading the saved pick here never runs on the server.
  const [teamId, setTeamId] = useState<string | null>(() => readTeam(id));
  const [all, setAll] = useState(false);

  const valid = teamId && board.teams.some((t) => t.id === teamId) ? teamId : null;
  const pick = useCallback(
    (t: string | null) => {
      setTeamId(t);
      writeTeam(id, t);
    },
    [id],
  );
  const games = useMemo(() => (valid ? gamesForTeam(board, valid) : []), [board, valid]);
  const next = nextGame(games);
  const name = valid ? teamNames(board).get(valid) : null;

  return (
    <div className="space-y-4">
      <div className="flex gap-2">
        <button type="button" onClick={() => setAll(false)} className={`min-h-[44px] flex-1 rounded-button border px-3 text-small font-semibold ${!all ? "border-pitch bg-pitch text-on-pitch" : "border-line bg-card text-ink"}`}>
          My team
        </button>
        <button type="button" onClick={() => setAll(true)} className={`min-h-[44px] flex-1 rounded-button border px-3 text-small font-semibold ${all ? "border-pitch bg-pitch text-on-pitch" : "border-line bg-card text-ink"}`}>
          All games
        </button>
      </div>

      {all ? (
        <AllGames board={board} />
      ) : !valid ? (
        <TeamPicker board={board} onPick={pick} />
      ) : (
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <h2 className="truncate font-serif text-h2 font-bold text-ink">{name}</h2>
              <p className="text-small text-muted">{games.length} {games.length === 1 ? "game" : "games"} so far</p>
            </div>
            <button type="button" onClick={() => pick(null)} className={pill}>
              Change team
            </button>
          </div>
          {next ? (
            <div className="rounded-card border border-pitch bg-overlay-subtle p-3 text-body font-semibold text-ink">
              {next.status === "in_progress" ? "Playing now" : "Next up"}: {easternClock(next.match.scheduled_at) || "time to be announced"}
              {next.match.field_number ? ` on field ${next.match.field_number}` : ""} vs {next.opponent}
            </div>
          ) : games.length ? (
            <div className="rounded-card border border-line bg-overlay-subtle p-3 text-body text-ink">All your games so far are done. Check the Bracket tab for what is next.</div>
          ) : null}
          {games.length ? (
            <ul className="space-y-2">
              {games.map((g) => (
                <GameRow key={g.match.id} g={g} highlight={next?.match.id === g.match.id} />
              ))}
            </ul>
          ) : (
            <p className="text-body text-muted">No games are scheduled for your team yet.</p>
          )}
        </div>
      )}
    </div>
  );
}

function StandingsTab({ board }: { board: LiveBoard }) {
  const names = teamNames(board);
  const inPlayoffs = playoffTeamIds(board);
  const groups = useMemo(() => {
    const by = new Map<string, LiveStandingRow[]>();
    for (const r of board.standings) by.set(r.group_id, [...(by.get(r.group_id) ?? []), r]);
    return [...by.values()].map((rows) => rows.sort((a, b) => a.rank - b.rank));
  }, [board.standings]);
  if (!groups.length) return <p className="text-body text-muted">The table appears once the groups are set.</p>;

  return (
    <div className="space-y-5">
      {groups.map((rows, gi) => (
        <section key={rows[0]!.group_id} className="space-y-2">
          {groups.length > 1 ? <h3 className="font-serif text-h3 font-bold text-ink">Group {gi + 1}</h3> : null}
          <div className={`${card} overflow-hidden`}>
            <div className="grid grid-cols-[1.5rem_1fr_1.6rem_1.6rem_1.6rem_1.6rem_2.2rem_2.2rem] items-center gap-1 bg-overlay-subtle px-3 py-2 text-[11px] font-bold uppercase text-muted">
              <span>#</span><span>Team</span><span className="text-center">P</span><span className="text-center">W</span><span className="text-center">D</span><span className="text-center">L</span><span className="text-center">GD</span><span className="text-center">Pts</span>
            </div>
            <ul>
              {rows.map((r) => (
                <li key={r.team_id} className="border-t border-line px-3 py-2.5">
                  <div className="grid grid-cols-[1.5rem_1fr_1.6rem_1.6rem_1.6rem_1.6rem_2.2rem_2.2rem] items-center gap-1 text-small text-ink">
                    <span className="text-muted">{r.rank}</span>
                    <span className="truncate font-semibold">
                      {names.get(r.team_id) ?? "Team"}
                      {inPlayoffs.has(r.team_id) ? <span className="ml-1.5 rounded-full bg-overlay-subtle px-1.5 py-0.5 text-[10px] font-bold uppercase text-ink">Playoffs</span> : null}
                    </span>
                    <span className="text-center">{r.played}</span>
                    <span className="text-center">{r.wins}</span>
                    <span className="text-center">{r.draws}</span>
                    <span className="text-center">{r.losses}</span>
                    <span className="text-center">{r.goal_difference > 0 ? `+${r.goal_difference}` : r.goal_difference}</span>
                    <span className="text-center font-bold">{r.points}</span>
                  </div>
                  {r.note ? <p className="mt-1 pl-7 text-[11px] text-muted">{r.note}</p> : null}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ))}
      <p className="text-small text-muted">Win 3 points, draw 1, loss 0. When teams are level on points, the tournament rules settle the order.</p>
    </div>
  );
}

function BracketTab({ board }: { board: LiveBoard }) {
  const names = teamNames(board);
  const rounds = bracketRounds(board);
  if (!rounds.length) return <p className="text-body text-muted">The bracket appears once the group games are done.</p>;
  const line = (id: string | null, label: string | null) => (id && names.get(id)) || label || "To be decided";
  return (
    <div className="space-y-5">
      {rounds.map((r) => (
        <section key={r.stage} className="space-y-2">
          <h3 className="font-serif text-h3 font-bold text-ink">{r.label}</h3>
          <ul className="space-y-2">
            {r.items.map((it) => {
              if (it.kind === "slot") {
                return (
                  <li key={it.slot.id} className={`${card} p-3 text-body text-ink`}>
                    {it.slot.is_bye ? (
                      <span className="font-semibold">{line(it.slot.team_a_id, it.slot.label_a)} has a bye</span>
                    ) : (
                      <>
                        <div className="font-semibold">{line(it.slot.team_a_id, it.slot.label_a)}</div>
                        <div className="font-semibold">{line(it.slot.team_b_id, it.slot.label_b)}</div>
                      </>
                    )}
                  </li>
                );
              }
              const m = it.match;
              if (m.is_bye) return (
                <li key={m.id} className={`${card} p-3 text-body font-semibold text-ink`}>{line(m.team_a_id, null)} has a bye</li>
              );
              const aWon = m.winner_id != null && m.winner_id === m.team_a_id;
              const bWon = m.winner_id != null && m.winner_id === m.team_b_id;
              return (
                <li key={m.id} className={`${card} p-3`}>
                  <div className="mb-1 flex items-center justify-between text-small text-muted">
                    <span>{[easternClock(m.scheduled_at), m.field_number ? `Field ${m.field_number}` : ""].filter(Boolean).join(" · ")}</span>
                    {m.status === "in_progress" ? <LiveTag /> : null}
                  </div>
                  <div className={`flex items-center justify-between text-body text-ink ${aWon ? "font-bold" : "font-semibold"}`}><span className="truncate">{line(m.team_a_id, null)}</span><span>{m.score_a ?? ""}</span></div>
                  <div className={`flex items-center justify-between text-body text-ink ${bWon ? "font-bold" : "font-semibold"}`}><span className="truncate">{line(m.team_b_id, null)}</span><span>{m.score_b ?? ""}</span></div>
                  {m.won_on_penalties ? <p className="mt-1 text-small text-muted">Won on penalties</p> : null}
                  <MvpVote match={m} />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

function ScorersTab({ board }: { board: LiveBoard }) {
  const mvps = board.mvp_leaders ?? [];
  return (
    <div className="space-y-4">
      <section aria-label="Top scorers" className="space-y-2">
        <h2 className="font-serif text-h3 font-bold text-ink">Top scorers</h2>
        {board.top_scorers.length ? (
          <ul className={`${card} divide-y divide-line px-3`}>
            {board.top_scorers.map((s) => (
              <li key={`${s.rank}-${s.name}`} className="flex items-center gap-3 py-3">
                <span className="w-6 text-body font-bold text-muted">{s.rank}</span>
                <span className="min-w-0 flex-1 truncate text-body font-semibold text-ink">{s.name}</span>
                <span className="font-serif text-h3 font-bold text-ink">{s.goals}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-body text-muted">No goals recorded yet.</p>
        )}
      </section>
      <section aria-label="Most MVP votes" className="space-y-2">
        <h2 className="font-serif text-h3 font-bold text-ink">Most MVP votes</h2>
        {mvps.length ? (
          <ul className={`${card} divide-y divide-line px-3`}>
            {mvps.map((s) => (
              <li key={`${s.rank}-${s.name}`} className="flex items-center gap-3 py-3">
                <span className="w-6 text-body font-bold text-muted">{s.rank}</span>
                <span className="min-w-0 flex-1 truncate text-body font-semibold text-ink">{s.name} ★</span>
                <span className="font-serif text-h3 font-bold text-ink">{s.votes}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-body text-muted">No MVP votes yet.</p>
        )}
      </section>
      <p className="text-small text-muted">Names show as first name and last initial. MVP votes add up every game's vote across the tournament.</p>
    </div>
  );
}

export default function LiveClient({ id }: { id: string }) {
  const token = useLiveToken();
  const [board, setBoard] = useState<LiveBoard | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const [tab, setTab] = useState<Tab>("games");

  const load = useCallback(async () => {
    try {
      const res = await fetch(`/api/live/${encodeURIComponent(id)}`, { cache: "no-store" });
      const body = (await res.json().catch(() => null)) as (LiveBoard & { error?: string }) | null;
      if (!res.ok || !body || body.error) {
        if (res.status === 404) setProblem(body?.error || "This tournament is not available.");
        else setStale(true);
        return;
      }
      setBoard(body);
      setProblem(null);
      setStale(false);
    } catch {
      setStale(true);
    }
  }, [id]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  if (problem) {
    return (
      <main className="mx-auto max-w-md px-4 py-10">
        <p className="rounded-card border border-line bg-card p-4 text-body text-ink">{problem}</p>
      </main>
    );
  }
  if (!board) {
    return (
      <main className="mx-auto max-w-md px-4 py-10">
        <p className="text-body text-muted">{stale ? "Could not load yet. Trying again..." : "Loading..."}</p>
      </main>
    );
  }

  const live = anyLive(board.matches);
  const anyScored = board.matches.some((m) => !m.is_bye && m.team_b_id && m.score_a !== null && m.score_b !== null);
  return (
    <LiveAuthContext.Provider value={token}>
    <main className="mx-auto max-w-md space-y-4 px-4 py-6 pb-24">
      <header className="space-y-1">
        <div className="flex items-start justify-between gap-3">
          <h1 className="font-serif text-h1 font-bold text-ink">{board.tournament.title}</h1>
          {live ? <LiveTag /> : board.tournament.finished ? <span className={pill}>Finished</span> : null}
        </div>
        <p className="text-small text-muted">{[dateLine(board.tournament.start_at), `${board.teams.length} teams`].filter(Boolean).join(" · ")}</p>
      </header>

      <nav aria-label="Sections" className="grid grid-cols-4 gap-1.5">
        {TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            aria-current={tab === t.key ? "page" : undefined}
            className={`min-h-[44px] rounded-full border px-1 text-small font-semibold ${tab === t.key ? "border-pitch bg-pitch text-on-pitch" : "border-line bg-overlay-subtle text-ink"}`}
          >
            {t.label}
          </button>
        ))}
      </nav>

      {token === null && anyScored ? (
        <p className="rounded-card border border-line bg-overlay-subtle p-3 text-small text-ink">
          Captains and players: <a href={liveSignInHref(id)} className="font-semibold underline">sign in</a> to vote for match MVP after your game.
        </p>
      ) : null}

      {stale ? <p className="rounded-card border border-warning bg-card p-3 text-small text-ink">Could not refresh just now. Showing the last update.</p> : null}

      {tab === "games" ? <GamesTab id={id} board={board} /> : null}
      {tab === "standings" ? <StandingsTab board={board} /> : null}
      {tab === "bracket" ? <BracketTab board={board} /> : null}
      {tab === "scorers" ? <ScorersTab board={board} /> : null}

      <p className="pt-2 text-center text-[11px] text-muted">Updates every few seconds. Times are Eastern.</p>
    </main>
    </LiveAuthContext.Provider>
  );
}
