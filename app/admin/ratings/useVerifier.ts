"use client";

import { useEffect, useState } from "react";
import type { SendResult } from "@/lib/ratings/rowSave";
import { VERIFY_URL, VERIFY_VALUE, createVerifier, type VerifyState } from "@/lib/ratings/verifyFlow";

type Api = (method: "GET" | "POST", url: string, body?: unknown) => Promise<SendResult>;

/** React wrapper around createVerifier (lib/ratings/verifyFlow.ts). */
export function useVerifier(opts: { api: Api; onVerified: (userId: string) => void }) {
  const [states, setStates] = useState<Record<string, VerifyState>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const build = (o: typeof opts) => ({
    send: (id: string) => o.api("POST", VERIFY_URL, { user_id: id, verification: VERIFY_VALUE }),
    onStates: setStates,
    onVerified: (id: string, note: string | null) => {
      setNotes((n) => {
        const next = { ...n };
        if (note) next[id] = note;
        else delete next[id];
        return next;
      });
      o.onVerified(id);
    },
  });
  const [verifier] = useState(() => createVerifier(build(opts)));
  useEffect(() => {
    verifier.update(build(opts));
  });
  return { states, notes, ask: verifier.ask, cancel: verifier.cancel, confirm: verifier.confirm };
}
