"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { easternClock } from "@/lib/tournament/scoringUi";
import { sendReport } from "@/lib/tournament/reportSend";
import { scorerProblem } from "@/lib/tournament/teamReportLogic";

/**
 * A team reports its group matches from a phone. Nothing here is a login: the link is the key. The page never says "sent" until the
 * server said so; what is typed stays on the screen (and on this phone) until then.
 */

type RosterPlayer = { key: string; name: string };
type MyReport = { own_score: number; opp_score: number; goals: { key: string | null; other: boolean }[] };
type Status = "not_reported" | "sent" | "other_sent" | "waiting_organizer" | "confirmed";
type MatchView = {
  id: string;
  time: string | null;
  field: number | null;
  slot: number | null;
  opponent: string;
  status: Status;
  my_report: MyReport | null;
  official: { own: number; opp: number } | null;
  can_edit: boolean;
};
type View = { team: { name: string }; roster: RosterPlayer[]; current_match_id: string | null; matches: MatchView[] };

/** One scorer tap: a roster key, or null for "Own goal / other". */
type Draft = { own: number; opp: number; scorers: (string | null)[]; touched: boolean; seq: number };

const MAX = 99;
const btn = "inline-flex min-h-[56px] items-center justify-center rounded-button px-5 py-3 text-body font-semibold disabled:opacity-50";
const btnPrimary = `${btn} bg-pitch text-on-pitch`;
const stepBtn = "inline-flex h-16 w-16 items-center justify-center rounded-button border border-line bg-overlay-subtle font-serif text-h2 font-bold text-ink disabled:opacity-40";

const draftKey = (token: string, matchId: string) => `report-draft:${token.slice(0, 12)}:${matchId}`;
function readDraft(token: string, matchId: string): Draft | null {
  try {
    const raw = localStorage.getItem(draftKey(token, matchId));
    return raw ? (JSON.parse(raw) as Draft) : null;
  } catch {
    return null;
  }
}
function writeDraft(token: string, matchId: string, d: Draft | null) {
  try {
    if (d) localStorage.setItem(draftKey(token, matchId), JSON.stringify(d));
    else localStorage.removeItem(draftKey(token, matchId));
  } catch {
    /* storage can be blocked: what is typed stays on screen anyway */
  }
}

function draftFromReport(r: MyReport | null): Draft {
  return r
    ? { own: r.own_score, opp: r.opp_score, scorers: r.goals.map((g) => (g.other ? null : g.key)), touched: true, seq: Date.now() }
    : { own: 0, opp: 0, scorers: [], touched: false, seq: Date.now() };
}

function statusLine(m: MatchView): string {
  if (m.status === "confirmed") return m.official ? `Confirmed ${m.official.own}–${m.official.opp}` : "Confirmed";
  if (m.status === "sent") return "Sent, waiting for the other team";
  if (m.status === "other_sent") return "The other team sent theirs";
  if (m.status === "waiting_organizer") return "Waiting for the organizer";
  return "Not reported";
}

export default function ReportClient({ token }: { token: string }) {
  const [view, setView] = useState<View | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [sending, setSending] = useState(false);
  const [notSent, setNotSent] = useState<string | null>(null);
  const [justSent, setJustSent] = useState<string | null>(null);
  const lock = useRef(false);
  const draftFor = useRef<string | null>(null);
  const lastMatch = useRef<string | null>(null);

  const url = `/api/report/${encodeURIComponent(token)}`;

  const load = useCallback(async () => {
    try {
      const res = await fetch(url, { cache: "no-store" });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.ok) {
        setProblem(typeof json?.error === "string" ? json.error : "The page could not load. Check your signal and reload.");
        return;
      }
      setProblem(null);
      setView(json as View);
    } catch {
      setProblem((p) => p ?? "No connection. Check your signal and reload.");
    }
  }, [url]);

  useEffect(() => {
    void load();
  }, [load]);

  // The statuses move on their own (the other team sends, the organizer decides): look again now and then.
  useEffect(() => {
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible" && !lock.current) void load();
    }, 20_000);
    return () => window.clearInterval(id);
  }, [load]);

  // The first match to show.
  useEffect(() => {
    if (view && selected === null) setSelected(view.current_match_id ?? view.matches[0]?.id ?? null);
  }, [view, selected]);

  const match = useMemo(() => view?.matches.find((m) => m.id === selected) ?? null, [view, selected]);

  // Set up the draft when the chosen match changes (never overwrite what is being typed on a refresh).
  useEffect(() => {
    if (!match) return;
    if (draftFor.current === match.id) return;
    draftFor.current = match.id;
    // Messages belong to the match they were about; a refresh of the same match keeps them.
    if (lastMatch.current !== match.id) {
      lastMatch.current = match.id;
      setNotSent(null);
      setJustSent(null);
    }
    if (!match.can_edit) return setDraft(null);
    const saved = readDraft(token, match.id);
    setDraft(saved ?? draftFromReport(match.my_report));
  }, [match, token]);

  function change(patch: (d: Draft) => Draft) {
    if (!match || !draft) return;
    const next = { ...patch(draft), touched: true, seq: Date.now() };
    setDraft(next);
    setJustSent(null);
    writeDraft(token, match.id, next);
  }

  const roster = view?.roster ?? [];
  const nameOf = (key: string | null) => (key === null ? "Own goal / other" : (roster.find((p) => p.key === key)?.name ?? "Player"));
  const countOf = (key: string | null) => (draft ? draft.scorers.filter((k) => k === key).length : 0);

  const sumProblem = draft ? scorerProblem(draft.own, draft.scorers.length) : null;
  const canSend = !!draft && draft.touched && !sumProblem && !sending && !!match?.can_edit;

  async function send() {
    if (!match || !draft || !canSend || lock.current) return;
    lock.current = true;
    setSending(true);
    setNotSent(null);
    try {
      const body = {
        match_id: match.id,
        own_score: draft.own,
        opp_score: draft.opp,
        goals: draft.scorers.map((k) => (k === null ? { other: true } : { key: k })),
        client_seq: draft.seq,
      };
      const result = await sendReport((u, init) => fetch(u, init), url, body);
      if (result.kind === "not_sent") return setNotSent(result.message);
      writeDraft(token, match.id, null);
      draftFor.current = null;
      if (result.kind === "locked") {
        setNotSent(result.message);
      } else {
        // Only now, with the server's word for it.
        setJustSent(result.status);
      }
      await load();
    } finally {
      lock.current = false;
      setSending(false);
    }
  }

  if (problem && !view) {
    return (
      <main className="mx-auto max-w-md px-4 py-10">
        <h1 className="font-serif text-h2 font-bold text-ink">Report your score</h1>
        <p role="alert" className="mt-4 rounded-card border border-warning bg-card p-4 text-body text-ink">
          {problem}
        </p>
      </main>
    );
  }
  if (!view) {
    return (
      <main className="mx-auto max-w-md px-4 py-10">
        <p className="text-body text-muted">Loading…</p>
      </main>
    );
  }

  const others = view.matches.filter((m) => m.id !== match?.id);

  return (
    <main className="mx-auto max-w-md space-y-5 px-4 py-6 pb-24">
      <header>
        <p className="text-small text-muted">Report your score</p>
        <h1 className="font-serif text-h2 font-bold text-ink">{view.team.name}</h1>
      </header>

      {problem ? (
        <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small text-ink">
          {problem}
        </p>
      ) : null}

      {!match ? (
        <p className="rounded-card border border-line bg-card p-4 text-body text-ink">Your group matches will show here once the schedule is set.</p>
      ) : (
        <section aria-label="Your match" className="space-y-4 rounded-card border border-line bg-card p-4">
          <div>
            <p className="text-small text-muted">{[easternClock(match.time), match.field ? `Field ${match.field}` : "", match.slot ? `Slot ${match.slot}` : ""].filter(Boolean).join(" · ") || "Group match"}</p>
            <h2 className="font-serif text-h3 font-bold text-ink">
              {view.team.name} vs {match.opponent}
            </h2>
          </div>

          {match.status === "confirmed" ? (
            <div role="status" className="space-y-1 rounded-card border border-line bg-overlay-subtle p-4">
              <p className="font-serif text-h3 font-bold text-ink">Confirmed</p>
              {match.official ? (
                <p className="text-body text-ink">
                  Final score: {view.team.name} {match.official.own}, {match.opponent} {match.official.opp}
                </p>
              ) : null}
              <p className="text-small text-muted">This score is final. Tell the organizer if it is wrong.</p>
            </div>
          ) : draft ? (
            <>
              <p className="text-small text-muted">Set the final score with + and −. Then tap the players who scored.</p>

              {([
                { label: view.team.name, value: draft.own, set: (v: number) => change((d) => ({ ...d, own: v })) },
                { label: match.opponent, value: draft.opp, set: (v: number) => change((d) => ({ ...d, opp: v })) },
              ] as const).map((row) => (
                <div key={row.label} className="flex items-center justify-between gap-3">
                  <p className="min-w-0 flex-1 truncate text-body font-semibold text-ink">{row.label}</p>
                  <button type="button" className={stepBtn} aria-label={`One less goal for ${row.label}`} onClick={() => row.set(Math.max(0, row.value - 1))}>
                    −
                  </button>
                  <p aria-label={`${row.label} score`} className="w-12 text-center font-serif text-h1 font-bold text-ink">
                    {row.value}
                  </p>
                  <button type="button" className={stepBtn} aria-label={`One more goal for ${row.label}`} disabled={row.value >= MAX} onClick={() => row.set(Math.min(MAX, row.value + 1))}>
                    +
                  </button>
                </div>
              ))}

              <div className="space-y-2">
                <h3 className="font-serif text-h3 font-bold text-ink">Who scored for {view.team.name}?</h3>
                <p className="text-small text-muted">Tap a name for each goal. Tap again for a second goal. Use − to take one off.</p>
                <ul className="space-y-2">
                  {[...roster.map((p) => ({ key: p.key as string | null, name: p.name })), { key: null, name: "Own goal / other" }].map((p) => {
                    const n = countOf(p.key);
                    return (
                      <li key={p.key ?? "other"} className="flex items-center gap-2">
                        <button
                          type="button"
                          className={`${btn} min-w-0 flex-1 justify-between border ${n > 0 ? "border-pitch bg-overlay text-ink" : "border-line bg-overlay-subtle text-ink"}`}
                          aria-label={`Add a goal for ${p.name}`}
                          onClick={() => change((d) => ({ ...d, scorers: [...d.scorers, p.key] }))}
                        >
                          <span className="truncate">{p.name}</span>
                          <span className="ml-2 font-serif text-h3">{n > 0 ? `× ${n}` : "+"}</span>
                        </button>
                        <button
                          type="button"
                          className={stepBtn}
                          aria-label={`Remove a goal for ${p.name}`}
                          disabled={n === 0}
                          onClick={() =>
                            change((d) => {
                              const at = d.scorers.lastIndexOf(p.key);
                              return at < 0 ? d : { ...d, scorers: d.scorers.filter((_, i) => i !== at) };
                            })
                          }
                        >
                          −
                        </button>
                      </li>
                    );
                  })}
                </ul>
                <p role="status" className={`rounded-card border p-3 text-small text-ink ${sumProblem ? "border-warning bg-card" : "border-line bg-overlay-subtle"}`}>
                  {sumProblem ?? `Goals picked: ${draft.scorers.length} of ${draft.own}. That matches your score.`}
                </p>
                {draft.scorers.length > 0 ? <p className="text-small text-muted">Picked so far: {draft.scorers.map(nameOf).join(", ")}.</p> : null}
              </div>

              {notSent ? (
                <p role="alert" className="rounded-card border border-warning bg-card p-3 text-small font-semibold text-ink">
                  {notSent}
                </p>
              ) : null}

              {justSent ? (
                <p role="status" className="rounded-card border border-line bg-overlay p-3 text-body font-semibold text-ink">
                  {justSent === "confirmed"
                    ? "Sent. Both teams agree. Confirmed."
                    : justSent === "waiting_organizer"
                      ? "Sent. The two scores are different, so the organizer will sort it out. You don't need to do anything."
                      : "Sent. Waiting for the other team to send theirs. You can still change it until both teams agree."}
                </p>
              ) : match.my_report && !notSent ? (
                <p role="status" className="rounded-card border border-line bg-overlay-subtle p-3 text-small text-ink">
                  {statusLine(match)}. You can change your score and send again until it is confirmed.
                </p>
              ) : null}

              <button type="button" className={`${btnPrimary} w-full`} disabled={!canSend} onClick={() => void send()}>
                {sending ? "Sending…" : match.my_report || justSent ? "Send changed score" : "Send score"}
              </button>
              {!draft.touched && !match.my_report ? <p className="text-small text-muted">Tap + or − first to set the score.</p> : null}
            </>
          ) : null}
        </section>
      )}

      {others.length > 0 ? (
        <section aria-label="Your other matches" className="space-y-2">
          <h2 className="font-serif text-h3 font-bold text-ink">Your matches</h2>
          <ul className="space-y-2">
            {others.map((m) => (
              <li key={m.id}>
                <button
                  type="button"
                  className="flex min-h-[56px] w-full items-center justify-between gap-3 rounded-card border border-line bg-card px-4 py-3 text-left"
                  onClick={() => {
                    setSelected(m.id);
                    window.scrollTo({ top: 0, behavior: "smooth" });
                  }}
                >
                  <span className="min-w-0">
                    <span className="block text-small text-muted">{[easternClock(m.time), m.field ? `Field ${m.field}` : ""].filter(Boolean).join(" · ")}</span>
                    <span className="block truncate text-body font-semibold text-ink">vs {m.opponent}</span>
                  </span>
                  <span className="shrink-0 text-small text-ink">{statusLine(m)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </main>
  );
}
