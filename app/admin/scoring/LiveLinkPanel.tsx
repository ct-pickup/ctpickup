"use client";

import { useState } from "react";

/**
 * The public live page for the tournament in view: a link anyone can open on a phone (no login) to see their team's games, times and
 * fields, the table, the bracket and the top scorers. Organizer side: copy it and send it to the captains and the group chat.
 */
export default function LiveLinkPanel({ tournamentId }: { tournamentId: string }) {
  const [copied, setCopied] = useState(false);
  const url = `${window.location.origin}/live/${tournamentId}`;

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section className="space-y-2 rounded-card border border-line bg-card p-4">
      <h2 className="font-serif text-h3 font-bold text-ink">Live page for players</h2>
      <p className="text-small text-muted">One link for everyone, no login. Shows each team&apos;s games, times and fields, the table, the bracket and top scorers. Names show as first name and last initial.</p>
      <p className="break-all rounded-card border border-line bg-overlay-subtle p-3 text-small text-ink">{url}</p>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void copy()} className="inline-flex min-h-[48px] items-center justify-center rounded-button bg-pitch px-4 py-3 text-small font-semibold text-on-pitch">
          {copied ? "Copied" : "Copy link"}
        </button>
        <a href={url} target="_blank" rel="noreferrer" className="inline-flex min-h-[48px] items-center justify-center rounded-button border border-line bg-overlay-subtle px-4 py-3 text-small font-semibold text-ink">
          Open
        </a>
      </div>
    </section>
  );
}
