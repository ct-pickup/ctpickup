"use client";

import { useEffect, useState } from "react";
import { createRowSaver, type RowState, type SendResult } from "@/lib/ratings/rowSave";

type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<SendResult>;

/** React wrapper around createRowSaver (lib/ratings/rowSave.ts): per row state and the one save path both tabs use. */
export function useRowSaver(opts: { api: Api; url: string; tournamentId: () => string | null; current: (userId: string) => number | null; onSaved: (userId: string, rating: number, extra?: { reliabilityRaised: boolean }) => void; focusNext: (userId: string) => void }) {
  const [rows, setRows] = useState<Record<string, RowState>>({});
  const [elite, setElite] = useState<ReadonlySet<string>>(new Set());
  const build = (o: typeof opts) => ({
    send: (id: string, rating: number, extra?: { knownElite?: boolean }) => o.api("POST", o.url, { user_id: id, rating, tournament_id: o.tournamentId(), ...(extra?.knownElite ? { known_elite: true } : {}) }),
    current: o.current,
    onRows: setRows,
    onElite: setElite,
    onSaved: o.onSaved,
    focusNext: o.focusNext,
  });
  const [saver] = useState(() => createRowSaver(build(opts)));
  useEffect(() => {
    saver.update(build(opts));
  });
  return { rows, elite, setElite: saver.setElite, confirmElite: saver.confirmElite, cancelElite: saver.cancelElite, edit: saver.edit, enter: saver.enter, button: saver.button, blur: saver.blur, undo: saver.undo, reset: saver.reset };
}
