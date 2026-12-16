"use client";

import { useEffect, useRef, useState } from "react";
import type { LiveGroup, LiveKnockoutSlot, LiveMatch, LivePageResult, LiveTournament } from "@/lib/tournament/livePage";

const REFRESH_MS = 20000;

export function ageText(seconds: number): string {
  if (seconds < 5) return "just now";
  if (seconds < 90) return `${seconds} seconds ago`;
  const m = Math.floor(seconds / 60);
  return m === 1 ? "1 minute ago" : `${m} minutes ago`;
}

function Pill({ label }: { label: string }) {
  const tone = label === "Live" ? "bg-pitch text-on-pitch" : label === "Up next" ? "border border-pitch-text text-pitch-text" : label === "Final" ? "bg-overlay text-ink" : "text-muted";
  return <span className={`inline-block rounded-button px-2 py-0.5 text-caption font-semibold ${tone}`}>{label}</span>;
}

function Score({ a, b }: { a: number | null; b: number | null }) {
  return <span className="min-w-[3rem] text-center font-serif text-h3 font-bold text-ink">{a === null || b === null ? "vs" : `${a} - ${b}`}</span>;
}

function MatchRow({ m }: { m: LiveMatch }) {
  return (
    <li className="rounded-card border border-line bg-card p-3">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-caption text-muted">{m.group ?? ""}</span>
        <Pill label={m.label} />
      </div>
      <div className="flex items-center justify-between gap-2 text-small text-ink">
        <span className="min-w-0 flex-1 truncate text-right font-semibold">{m.a}</span>
        <Score a={m.scoreA} b={m.scoreB} />
        <span className="min-w-0 flex-1 truncate font-semibold">{m.b}</span>
      </div>
    </li>
  );
}

function GroupTable({ g }: { g: LiveGroup }) {
  return (
    <section className="rounded-card border border-line bg-card p-3">
      <h3 className="mb-2 font-serif text-h3 font-bold text-ink">{g.name}</h3>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-small text-ink">
          <thead>
            <tr className="text-left text-caption text-muted">
              <th className="py-1 pr-2">Team</th>
              <th className="px-1 text-right" title="Played">P</th>
              <th className="px-1 text-right" title="Won">W</th>
              <th className="px-1 text-right" title="Drawn">D</th>
              <th className="px-1 text-right" title="Lost">L</th>
              <th className="px-1 text-right" title="Goal difference">GD</th>
              <th className="px-1 text-right" title="Goals for">GF</th>
              <th className="pl-1 text-right" title="Points">Pts</th>
            </tr>
          </thead>
          <tbody>
            {g.rows.map((r, i) => (
              <tr key={`${r.team}-${i}`} className="border-t border-line">
                <td className="py-2 pr-2 font-semibold">
                  {i + 1}. {r.team}
                  {r.byDraw ? <span title="Place decided by the draw"> *</span> : null}
                </td>
                <td className="px-1 text-right">{r.played}</td>
                <td className="px-1 text-right">{r.won}</td>
                <td className="px-1 text-right">{r.drawn}</td>
                <td className="px-1 text-right">{r.lost}</td>
                <td className="px-1 text-right">{r.goalDifference > 0 ? `+${r.goalDifference}` : r.goalDifference}</td>
                <td className="px-1 text-right">{r.goalsFor}</td>
                <td className="pl-1 text-right font-bold">{r.points}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {g.note ? <p className="mt-2 text-caption text-muted">* {g.note}</p> : null}
    </section>
  );
}

function KoSlot({ s }: { s: LiveKnockoutSlot }) {
  return (
    <li className="rounded-card border border-line bg-card p-3">
      <div className="mb-1 flex justify-end">{s.label === "Waiting" ? <span className="text-caption text-muted">Waiting</span> : <Pill label={s.label} />}</div>
      <div className="flex items-center justify-between gap-2 text-small text-ink">
        <span className="min-w-0 flex-1 truncate text-right font-semibold">{s.a}</span>
        <Score a={s.scoreA} b={s.scoreB} />
        <span className="min-w-0 flex-1 truncate font-semibold">{s.b}</span>
      </div>
      {s.penalties ? <p className="mt-1 text-center text-caption text-muted">{s.penalties}</p> : null}
    </li>
  );
}

/** The page body for one tournament. Pure: the same markup is used for the first (server) render and every refresh. */
export function LiveBody({ t }: { t: LiveTournament }) {
  return (
    <div className="space-y-6">
      <header className="space-y-1">
        <h1 className="font-serif text-h2 font-bold text-ink sm:text-h1">{t.title}</h1>
        <p className="text-small text-ink">
          <span className="font-semibold">{t.status}</span>
        </p>
        {t.startEastern ? <p className="text-small text-muted">{t.startEastern}</p> : null}
        {t.venue ? <p className="text-small text-muted">{t.venue}</p> : null}
      </header>

      {t.champion ? (
        <section className="rounded-card border border-pitch-text bg-card p-4 text-center">
          <p className="text-caption text-muted">Champion</p>
          <p className="font-serif text-h2 font-bold text-ink">{t.champion}</p>
        </section>
      ) : null}

      {t.phase === "registration" ? (
        <section className="space-y-2">
          <h2 className="font-serif text-h3 font-bold text-ink">Registered teams</h2>
          {t.registered.length ? (
            <ul className="space-y-2">
              {t.registered.map((r) => (
                <li key={r.name} className="flex items-center justify-between rounded-card border border-line bg-card p-3 text-small text-ink">
                  <span className="font-semibold">{r.name}</span>
                  <span className="text-muted">{r.players} players</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="text-small text-muted">No teams are registered yet. Check back soon.</p>
          )}
        </section>
      ) : null}

      {t.groups.length ? (
        <section className="space-y-3">
          <h2 className="font-serif text-h3 font-bold text-ink">Groups</h2>
          {t.groups.map((g) => (
            <GroupTable key={g.name} g={g} />
          ))}
        </section>
      ) : null}

      {t.knockout.length ? (
        <section className="space-y-3">
          <h2 className="font-serif text-h3 font-bold text-ink">Knockout</h2>
          {t.knockout.map((r) => (
            <div key={r.label} className="space-y-2">
              <h3 className="text-small font-semibold text-muted">{r.label}</h3>
              <ul className="space-y-2">
                {r.slots.map((s) => (
                  <KoSlot key={s.id} s={s} />
                ))}
              </ul>
            </div>
          ))}
        </section>
      ) : null}

      {t.rounds.length ? (
        <section className="space-y-3">
          <h2 className="font-serif text-h3 font-bold text-ink">Group matches</h2>
          {t.rounds.map((r) => (
            <div key={r.label} className="space-y-2">
              <h3 className="text-small font-semibold text-muted">{r.label}</h3>
              <ul className="space-y-2">
                {r.matches.map((m) => (
                  <MatchRow key={m.id} m={m} />
                ))}
              </ul>
            </div>
          ))}
        </section>
      ) : null}

      {t.topScorers.length ? (
        <section className="space-y-2">
          <h2 className="font-serif text-h3 font-bold text-ink">Top scorers</h2>
          <ol className="space-y-1">
            {t.topScorers.map((s, i) => (
              <li key={s.name} className="flex justify-between rounded-card border border-line bg-card px-3 py-2 text-small text-ink">
                <span>
                  {i + 1}. {s.name}
                </span>
                <span className="font-semibold">{s.goals}</span>
              </li>
            ))}
          </ol>
        </section>
      ) : null}

      {t.visibleUntil ? <p className="text-caption text-muted">Results stay here for 24 hours after the final.</p> : null}
    </div>
  );
}

export function Message({ title, body }: { title: string; body: string }) {
  return (
    <div className="space-y-2 py-10 text-center">
      <h1 className="font-serif text-h2 font-bold text-ink">{title}</h1>
      <p className="text-small text-muted">{body}</p>
      <p>
        <a href="/tournament" className="inline-flex min-h-[44px] items-center justify-center rounded-button bg-pitch px-6 py-3 text-small font-semibold text-on-pitch">
          See tournaments
        </a>
      </p>
    </div>
  );
}

export function LiveResult({ r }: { r: LivePageResult }) {
  if (r.state === "ok") return <LiveBody t={r} />;
  if (r.state === "ended") return <Message title={r.title} body="This tournament has ended. Thanks for playing and for watching." />;
  if (r.state === "canceled") return <Message title={r.title} body="This tournament was canceled." />;
  return <Message title="We can't find that tournament" body="Check the link, or look for it on the tournaments page." />;
}

/** Refreshes itself every 20 seconds without reloading the page, and says how old what you are looking at is. */
export default function LiveBracketView({ slug, initial }: { slug: string; initial: LivePageResult }) {
  const [result, setResult] = useState<LivePageResult>(initial);
  const [updatedAt, setUpdatedAt] = useState<number>(() => Date.now());
  const [now, setNow] = useState<number>(() => Date.now());
  const [stale, setStale] = useState(false);
  const busy = useRef(false);

  useEffect(() => {
    let alive = true;
    async function refresh() {
      if (busy.current || (typeof document !== "undefined" && document.hidden)) return;
      busy.current = true;
      try {
        const res = await fetch(`/api/tournament/live?slug=${encodeURIComponent(slug)}`, { cache: "no-store" });
        if (res.status === 503) throw new Error("unavailable");
        const json = (await res.json()) as LivePageResult;
        if (alive) {
          setResult(json);
          setUpdatedAt(Date.now());
          setStale(false);
        }
      } catch {
        // Keep showing the last good page and say so.
        if (alive) setStale(true);
      } finally {
        busy.current = false;
      }
    }
    const poll = setInterval(refresh, REFRESH_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => {
      if (!document.hidden) void refresh();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(poll);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [slug]);

  const seconds = Math.max(0, Math.round((now - updatedAt) / 1000));
  return (
    <div>
      <LiveResult r={result} />
      {result.state === "ok" ? (
        <p className="mt-6 text-caption text-muted" aria-live="polite">
          Updated {ageText(seconds)}
          {stale ? ". Could not refresh just now, showing the last update." : ""}
        </p>
      ) : null}
    </div>
  );
}
