"use client";

import { formatStars } from "@/lib/ratings/starScale";
import type { RowState } from "@/lib/ratings/rowSave";
import { verifyPrompt, type VerifyState } from "@/lib/ratings/verifyFlow";
import { elitePrompt } from "@/lib/ratings/eligibility";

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
  onSave: () => void;
  verified: boolean;
  /** Yellow note about the rating being above what the player's eligibility allows. */
  warning: string | null;
  verifyState: VerifyState | undefined;
  verifyNote?: string;
  onVerifyAsk: () => void;
  onVerifyCancel: () => void;
  onVerifyConfirm: () => void;
  /** Verified players below 85 reliability get the "Known elite player" tick. */
  canElite: boolean;
  elite: boolean;
  onEliteChange: (on: boolean) => void;
  onEliteConfirm: () => void;
  onEliteCancel: () => void;
  onBlur: () => void;
  onUndo: (previous: number) => void;
}) {
  const { name, subtitle, rating, rated, state: st, registerInput } = props;
  return (
    <li className="rounded-card border border-line bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-small font-semibold text-ink">
            {name}
            {!rated ? <span className="ml-2 rounded-button border border-warning px-2 py-0.5 text-caption font-semibold text-ink">unrated</span> : null}
            {props.verified ? <span className="ml-2 rounded-button border border-line bg-overlay-subtle px-2 py-0.5 text-caption font-semibold text-ink">Verified</span> : null}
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
            onBlur={props.onBlur}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                props.onEnter();
              }
            }}
            className="min-h-[48px] w-24 rounded-button border border-line bg-card px-3 text-center font-serif text-h3 font-bold text-ink"
          />
          <button
            type="button"
            disabled={st?.status === "saving"}
            onClick={props.onSave}
            aria-label={`Save rating for ${name}`}
            className="inline-flex min-h-[48px] min-w-[72px] items-center justify-center rounded-button bg-pitch px-4 text-small font-semibold text-on-pitch disabled:opacity-50"
          >
            {st?.status === "saving" ? "Saving..." : "Save"}
          </button>
          <span aria-live="polite" className="w-6 text-center text-h3 text-ink">
            {st?.status === "saved" ? "✓" : ""}
          </span>
          {!props.verified ? (
            <button
              type="button"
              disabled={props.verifyState?.status === "verifying"}
              onClick={props.onVerifyAsk}
              aria-label={`Verify ${name}`}
              className="inline-flex min-h-[48px] min-w-[72px] items-center justify-center rounded-button border border-line bg-overlay-subtle px-4 text-small font-semibold text-ink disabled:opacity-50"
            >
              Verify
            </button>
          ) : null}
        </div>
      </div>
      {props.canElite ? (
        <label className="mt-2 flex min-h-[48px] items-center gap-3 text-small text-ink">
          <input type="checkbox" className="h-6 w-6" checked={props.elite} onChange={(e) => props.onEliteChange(e.target.checked)} />
          Known elite player (sets reliability to 85 when you save)
        </label>
      ) : null}
      {st?.status === "confirming" ? (
        <div role="alertdialog" aria-label={`Known elite player ${name}`} className="mt-2 space-y-2 rounded-card border border-line bg-overlay-subtle p-3">
          <p className="text-small font-semibold text-ink">{elitePrompt(name)}</p>
          <div className="flex gap-2">
            <button type="button" onClick={props.onEliteCancel} className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-button border border-line bg-card px-4 text-small font-semibold text-ink">
              Cancel
            </button>
            <button type="button" onClick={props.onEliteConfirm} className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-button bg-pitch px-4 text-small font-semibold text-on-pitch">
              Save as known elite
            </button>
          </div>
        </div>
      ) : null}
      {props.verifyState?.status === "confirming" || props.verifyState?.status === "verifying" ? (
        <div role="alertdialog" aria-label={`Verify ${name}`} className="mt-2 space-y-2 rounded-card border border-line bg-overlay-subtle p-3">
          <p className="text-small font-semibold text-ink">{verifyPrompt(name)}</p>
          <div className="flex gap-2">
            <button type="button" disabled={props.verifyState.status === "verifying"} onClick={props.onVerifyCancel} className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-button border border-line bg-card px-4 text-small font-semibold text-ink disabled:opacity-50">
              Cancel
            </button>
            <button type="button" disabled={props.verifyState.status === "verifying"} onClick={props.onVerifyConfirm} className="inline-flex min-h-[48px] flex-1 items-center justify-center rounded-button bg-pitch px-4 text-small font-semibold text-on-pitch disabled:opacity-50">
              {props.verifyState.status === "verifying" ? "Verifying..." : "Verify"}
            </button>
          </div>
        </div>
      ) : null}
      {props.verifyState?.status === "error" ? <p role="alert" className="mt-2 text-small font-semibold text-coral-text">{props.verifyState.message}</p> : null}
      {props.verifyNote ? <p role="alert" className="mt-2 text-small font-semibold text-coral-text">{props.verifyNote}</p> : null}
      {props.warning ? <p role="status" className="mt-2 rounded-card border border-warning bg-overlay-subtle p-2 text-small text-ink">{props.warning}</p> : null}
      {st?.status === "error" ? <p role="alert" className="mt-2 text-small font-semibold text-coral-text">{st.message}</p> : null}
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
