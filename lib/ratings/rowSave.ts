import { formatStars, parseRatingInput } from "@/lib/ratings/starScale";

/**
 * Save logic for one row on the admin Ratings page, shared by the Teams tab and the All players tab.
 * iPhone's number keypad has no Enter key, so a row saves three ways: the Save button, tapping away (blur) when the value is new and valid,
 * and Enter on a desktop. All three end up in performSave. A row only ever shows "saved" after the server said ok.
 */

export type RowState = { text: string; status: "idle" | "saving" | "saved" | "error"; message?: string; previous?: number | null };
export type SaveTrigger = "button" | "enter" | "blur" | "undo";
export type SendResult = { status: number; json: Record<string, unknown> | null };

export const SAVE_MESSAGES = {
  noConnection: "No connection, so this was not saved. Your number is still here. Tap Save to try again.",
  notAllowed: "This account is not allowed to rate players, so this was not saved. Sign in as an admin and try again.",
  generic: "That did not save. Tap Save to try again.",
} as const;

/** True when the typed text is a valid rating that is not the number the player already has. */
export function isNewValidValue(text: string, current: number | null | undefined): boolean {
  if (!text.trim()) return false;
  const parsed = parseRatingInput(text);
  if (!parsed.ok) return false;
  return current == null || Math.abs(parsed.value - current) > 0.0049;
}

/** Blur saves only a changed, valid number: never an empty box, an unchanged one, one that is not a rating, or a row that is already saving. */
export function shouldSaveOnBlur(text: string, current: number | null | undefined, state?: RowState): boolean {
  if (state?.status === "saving") return false;
  return isNewValidValue(text, current);
}

/** Plain words for a failed request. */
export function failureMessage(r: SendResult): string {
  if (r.status === 0) return SAVE_MESSAGES.noConnection;
  if (r.status === 401 || r.status === 403) return SAVE_MESSAGES.notAllowed;
  const msg = r.json && typeof r.json.error === "string" ? r.json.error : "";
  return msg || SAVE_MESSAGES.generic;
}

export type SaveOutcome = { ok: true; rating: number; previous: number | null } | { ok: false };

/** Validate, show "Saving", send, then show saved or the error. `setState` is called with every state the row passes through. */
export async function performSave(input: { text: string; send: (rating: number) => Promise<SendResult>; setState: (s: RowState) => void }): Promise<SaveOutcome> {
  const { text, send, setState } = input;
  const parsed = parseRatingInput(text);
  if (!parsed.ok) {
    setState({ text, status: "error", message: parsed.message });
    return { ok: false };
  }
  setState({ text, status: "saving" });
  let r: SendResult;
  try {
    r = await send(parsed.value);
  } catch {
    r = { status: 0, json: null };
  }
  const rating = Number(r.json?.rating);
  if (r.status !== 200 || r.json?.ok !== true || !Number.isFinite(rating)) {
    setState({ text, status: "error", message: failureMessage(r) });
    return { ok: false };
  }
  const previous = r.json.previous == null ? null : Number(r.json.previous);
  setState({ text: formatStars(rating), status: "saved", previous, message: typeof r.json.note === "string" ? r.json.note : undefined });
  return { ok: true, rating, previous };
}

/**
 * The per-row behaviour of the page without any React: which rows are saving, what each row shows, and what each way of saving does.
 * The page's hook (app/admin/ratings/useRowSaver.ts) is a thin wrapper, so this is what the tests drive.
 */
export type RowSaverOptions = {
  send: (userId: string, rating: number) => Promise<SendResult>;
  /** The rating the app currently shows for this player (null when unrated). */
  current: (userId: string) => number | null;
  onRows: (rows: Record<string, RowState>) => void;
  onSaved: (userId: string, rating: number) => void;
  focusNext: (userId: string) => void;
};

export function createRowSaver(initial: RowSaverOptions) {
  let opts = initial;
  let rows: Record<string, RowState> = {};
  const busy = new Set<string>();
  const publish = () => opts.onRows(rows);
  const put = (id: string, s: RowState) => {
    rows = { ...rows, [id]: s };
    publish();
  };

  async function save(id: string, text: string, trigger: SaveTrigger): Promise<void> {
    if (busy.has(id)) return; // a tap while saving, or a Save tap right after the blur save, never sends twice
    busy.add(id);
    try {
      const out = await performSave({ text, setState: (s) => put(id, s), send: (rating) => opts.send(id, rating) });
      if (out.ok) {
        opts.onSaved(id, out.rating);
        if (trigger === "enter" || trigger === "button") opts.focusNext(id);
      }
    } finally {
      busy.delete(id);
    }
  }

  return {
    /** The page passes its newest callbacks after every render. */
    update: (next: RowSaverOptions) => {
      opts = next;
    },
    rows: () => rows,
    edit: (id: string, text: string) => put(id, { text, status: "idle" }),
    enter: (id: string) => save(id, rows[id]?.text ?? "", "enter"),
    button: (id: string) => save(id, rows[id]?.text ?? "", "button"),
    blur: async (id: string) => {
      const st = rows[id];
      if (st && shouldSaveOnBlur(st.text, opts.current(id), st)) await save(id, st.text, "blur");
    },
    undo: (id: string, previous: number) => save(id, formatStars(previous), "undo"),
    reset: () => {
      rows = {};
      publish();
    },
  };
}
