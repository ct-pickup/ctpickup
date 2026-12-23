"use client";

import { useState } from "react";
import type { RatingOptionsView } from "@/shared/ratedTournament";

/**
 * The two tournament switches the phone app's admin screen already has, on the website: Rated (read-only here, because it locks once a match
 * has a score) and Counts for season (can change any time; scored matches follow). Setting it is one POST to the same route the app uses.
 */
type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<{ status: number; json: { error?: string } | null }>;

const btn = "inline-flex min-h-[48px] items-center justify-center rounded-button px-4 py-3 text-small font-semibold disabled:opacity-50";

export default function SeasonPanel({
  tournamentId,
  options,
  api,
  disabled,
  onChanged,
}: {
  tournamentId: string;
  options: RatingOptionsView;
  api: Api;
  disabled: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  async function setSeason(next: boolean) {
    if (busy) return;
    setBusy(true);
    setNote(null);
    const r = await api("POST", "/api/admin/tournaments/bracket", { tournament_id: tournamentId, action: "set_rating_options", count_for_season: next });
    setBusy(false);
    if (r.status !== 200) return setNote({ kind: "error", text: r.json?.error ?? "That did not save. Try again." });
    setNote({ kind: "ok", text: next ? "Counts for season is on." : "Counts for season is off." });
    await onChanged();
  }

  return (
    <section aria-label="Season and ratings" className="space-y-2 rounded-card border border-line bg-card p-4">
      <h2 className="font-serif text-h3 font-bold text-ink">Season and ratings</h2>
      <p className="text-small text-ink">{options.rated_label}</p>
      <p className="text-small text-muted">{options.rated_note}</p>
      <p className="text-small text-ink">{options.season_label}</p>
      <p className="text-small text-muted">{options.season_note}</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          className={`${btn} ${options.count_for_season ? "border border-line bg-overlay-subtle text-ink" : "bg-pitch text-on-pitch"}`}
          disabled={disabled || busy}
          onClick={() => void setSeason(!options.count_for_season)}
        >
          {busy ? "Saving..." : options.count_for_season ? "Turn Counts for season off" : "Turn Counts for season on"}
        </button>
      </div>
      {note ? (
        <p role="status" className={`text-small ${note.kind === "error" ? "text-error" : "text-ink"}`}>
          {note.text}
        </p>
      ) : null}
    </section>
  );
}
