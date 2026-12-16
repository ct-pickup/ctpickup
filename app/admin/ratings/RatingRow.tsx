"use client";

import { formatStars } from "@/lib/ratings/starScale";

export type RowState = { text: string; status: "idle" | "saving" | "saved" | "error"; message?: string; previous?: number | null };

/** One player row, the same on the Teams tab and the All players tab: name, stars now, unrated tag, one number box, check mark, error, previous value and Undo. */
export default function RatingRow(props: {
  name: string;
  subtitle?: string;
  rating: number | null;
  rated: boolean;
  state: RowState | undefined;
  registerInput: (el: HTMLInputElement | null) => void;
  onChange: (text: string) => void;
  onEnter: () => void;
  onUndo: (previous: number) => void;
}) {
  const { name, subtitle, rating, rated, state: st, registerInput } = props;
  return (
    <li className="rounded-card border border-line bg-card p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-small font-semibold text-ink">
            {name}
            {!rated ? <span className="ml-2 rounded-button border border-warning px-2 py-0.5 text-caption font-semibold text-ink">unrated</span> : null}
          </p>
          <p className="truncate text-caption text-muted">
            {subtitle ? `${subtitle} · ` : ""}now {rating != null ? formatStars(rating) : "none"}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <input
            ref={registerInput}
            type="text"
            inputMode="decimal"
            enterKeyHint="next"
            aria-label={`Rating for ${name}`}
            placeholder="3.5"
            value={st?.text ?? ""}
            onChange={(e) => props.onChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                props.onEnter();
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
            <button className="ml-2 min-h-[44px] font-semibold text-ink underline" onClick={() => props.onUndo(st.previous!)}>
              Undo
            </button>
          ) : null}
        </p>
      ) : null}
    </li>
  );
}
