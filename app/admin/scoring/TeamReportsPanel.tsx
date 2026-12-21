"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { easternClock } from "@/lib/tournament/scoringUi";

/**
 * Team score reports, organizer side: every team's private link (copy, QR, new link) and the matches that need a decision.
 * The save itself is the same one the scoring page uses; "Enter my own score" opens the match in the list below.
 */

type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

type LinkRow = { captain_id: string; team_name: string; token: string };
type Item = {
  kind: "differ" | "agreed_not_saved" | "single_pending" | "single_waiting";
  match_id: string;
  time: string | null;
  field: number | null;
  slot: number | null;
  team_a: { id: string; name: string };
  team_b: { id: string; name: string };
  reports: { captain_id: string; team_name: string; score_a: number; score_b: number; scorers: string[] }[];
};

const API = "/api/admin/tournaments/team-reports";
const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";
const btnPrimary = `${btn} bg-pitch text-on-pitch`;
const btnQuiet = `${btn} border border-line bg-overlay-subtle text-ink`;

const KIND_TEXT: Record<Item["kind"], string> = {
  differ: "The two teams sent different scores",
  agreed_not_saved: "Both teams sent the same score, but it did not save",
  single_pending: "Only one team reported, and the match slot is over",
  single_waiting: "Only one team has reported so far",
};

const linkUrl = (token: string) => `${window.location.origin}/report/${token}`;

export default function TeamReportsPanel({
  tournamentId,
  api,
  disabled,
  onChanged,
  onEnterOwn,
  askConfirm,
  say,
}: {
  tournamentId: string;
  api: Api;
  disabled: boolean;
  onChanged: () => Promise<void> | void;
  onEnterOwn: (matchId: string) => void;
  askConfirm: (c: { title: string; body: string; run: () => void }) => void;
  say: (m: { kind: "ok" | "error"; text: string }) => void;
}) {
  const [links, setLinks] = useState<LinkRow[] | null>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [notice, setNotice] = useState<string | null>(null);
  const [qr, setQr] = useState<{ id: string; src: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const lock = useRef(false);

  const refreshItems = useCallback(async () => {
    const r = await api("GET", `${API}?tournament_id=${encodeURIComponent(tournamentId)}`);
    const j = r.json as { attention?: Item[]; error?: string } | null;
    if (r.status === 200) {
      setItems(j?.attention ?? []);
      setNotice(null);
    } else if (r.status === 503) setNotice(j?.error ?? "Score reporting is not switched on yet.");
  }, [api, tournamentId]);

  const loadLinks = useCallback(async () => {
    const r = await api("POST", API, { action: "ensure_links", tournament_id: tournamentId });
    const j = r.json as { links?: LinkRow[]; error?: string } | null;
    if (r.status === 200) setLinks(j?.links ?? []);
    else if (r.status === 503) setNotice(j?.error ?? "Score reporting is not switched on yet.");
    else say({ kind: "error", text: j?.error ?? "Could not load the team links." });
  }, [api, tournamentId, say]);

  useEffect(() => {
    void loadLinks();
    void refreshItems();
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshItems();
    }, 20_000);
    return () => window.clearInterval(id);
  }, [loadLinks, refreshItems]);

  async function guarded(key: string, run: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(key);
    try {
      await run();
    } finally {
      lock.current = false;
      setBusy(null);
    }
  }

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      say({ kind: "ok", text: `Copied ${what}.` });
    } catch {
      window.prompt("Copy this:", text);
    }
  }

  async function showQr(l: LinkRow) {
    if (qr?.id === l.captain_id) return setQr(null);
    const QRCode = (await import("qrcode")).default;
    setQr({ id: l.captain_id, src: await QRCode.toDataURL(linkUrl(l.token), { margin: 2, width: 280 }) });
  }

  function newLink(l: LinkRow) {
    askConfirm({
      title: `Make a new link for ${l.team_name}?`,
      body: "The old link stops working at once. Send the new link to the team.",
      run: () =>
        void guarded(`new:${l.captain_id}`, async () => {
          const r = await api("POST", API, { action: "regenerate_link", tournament_id: tournamentId, captain_id: l.captain_id });
          const j = r.json as { link?: LinkRow; error?: string } | null;
          if (r.status !== 200 || !j?.link) return say({ kind: "error", text: j?.error ?? "Could not make a new link." });
          setLinks((cur) => (cur ?? []).map((x) => (x.captain_id === l.captain_id ? j.link! : x)));
          setQr(null);
          say({ kind: "ok", text: `New link for ${l.team_name} made. The old one no longer works.` });
        }),
    });
  }

  async function accept(it: Item, captainId: string, teamName: string) {
    await guarded(`accept:${it.match_id}:${captainId}`, async () => {
      const r = await api("POST", API, { action: "accept_report", tournament_id: tournamentId, match_id: it.match_id, captain_id: captainId });
      const j = r.json as { error?: string } | null;
      if (r.status !== 200) return say({ kind: "error", text: j?.error ?? "That did not save." });
      say({ kind: "ok", text: `Saved ${teamName}'s score as official.` });
      await Promise.all([refreshItems(), onChanged()]);
    });
  }

  const flagged = items.filter((i) => i.kind !== "single_waiting");
  const waiting = items.filter((i) => i.kind === "single_waiting");

  return (
    <section aria-label="Team score reports" className="space-y-3 rounded-card border border-line bg-overlay-subtle p-3">
      <h2 className="font-serif text-h3 font-bold text-ink">Team score reports</h2>
      {notice ? <p role="status" className="text-small text-ink">{notice}</p> : null}

      <div className="space-y-3">
        <h3 className="text-small font-semibold text-ink">Needs your decision ({flagged.length})</h3>
        {flagged.length === 0 ? <p className="text-small text-muted">Nothing to decide. Matches both teams agree on save by themselves.</p> : null}
        {flagged.map((it) => (
          <div key={it.match_id} className="space-y-2 rounded-card border border-warning bg-card p-3">
            <p className="text-small text-muted">{[easternClock(it.time), it.field ? `Field ${it.field}` : "", it.slot ? `Slot ${it.slot}` : ""].filter(Boolean).join(" · ")}</p>
            <p className="font-semibold text-ink">
              {it.team_a.name} vs {it.team_b.name}
            </p>
            <p className="text-small text-ink">{KIND_TEXT[it.kind]}.</p>
            <ul className="grid gap-2 sm:grid-cols-2">
              {it.reports.map((r) => (
                <li key={r.captain_id} className="rounded-card border border-line p-2 text-small text-ink">
                  <p className="font-semibold">{r.team_name} says</p>
                  <p>
                    {it.team_a.name} {r.score_a}, {it.team_b.name} {r.score_b}
                  </p>
                  <p className="text-muted">{r.scorers.length ? `Scorers: ${r.scorers.join(", ")}` : "No scorers listed"}</p>
                  <button className={`${btnPrimary} mt-2 w-full`} disabled={disabled || busy !== null} onClick={() => void accept(it, r.captain_id, r.team_name)}>
                    {busy === `accept:${it.match_id}:${r.captain_id}` ? "Saving…" : `Accept ${r.team_name}'s score`}
                  </button>
                </li>
              ))}
            </ul>
            <button className={btnQuiet} disabled={disabled} onClick={() => onEnterOwn(it.match_id)}>
              Enter my own score
            </button>
          </div>
        ))}
        {waiting.length ? (
          <p className="text-small text-muted">
            Waiting for the other team: {waiting.map((w) => `${w.team_a.name} vs ${w.team_b.name}`).join("; ")}.
          </p>
        ) : null}
      </div>

      <details className="rounded-card border border-line bg-card p-3">
        <summary className="min-h-[48px] cursor-pointer py-3 text-small font-semibold text-ink">Team links ({links?.length ?? 0})</summary>
        <div className="space-y-3 pt-2">
          <p className="text-small text-muted">Each team has its own private link. Send it to the captain (a text or a screenshot of the QR code). It only opens that team&apos;s group matches.</p>
          {links && links.length > 0 ? (
            <button className={btnQuiet} onClick={() => void copy(links.map((l) => `${l.team_name}: ${linkUrl(l.token)}`).join("\n"), "all links")}>
              Copy all links
            </button>
          ) : null}
          <ul className="space-y-2">
            {(links ?? []).map((l) => (
              <li key={l.captain_id} className="space-y-2 rounded-card border border-line p-2">
                <p className="font-semibold text-ink">{l.team_name}</p>
                <p className="break-all text-caption text-muted">{linkUrl(l.token)}</p>
                <div className="flex flex-wrap gap-2">
                  <button className={btnQuiet} onClick={() => void copy(linkUrl(l.token), `${l.team_name}'s link`)}>
                    Copy link
                  </button>
                  <button className={btnQuiet} onClick={() => void showQr(l)}>
                    {qr?.id === l.captain_id ? "Hide QR code" : "Show QR code"}
                  </button>
                  <button className={btnQuiet} disabled={disabled || busy !== null} onClick={() => newLink(l)}>
                    Make a new link
                  </button>
                </div>
                {qr?.id === l.captain_id ? (
                  // eslint-disable-next-line @next/next/no-img-element -- a data URL made in the browser
                  <img src={qr.src} alt={`QR code for ${l.team_name}`} width={280} height={280} className="rounded-card border border-line" />
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      </details>
    </section>
  );
}
