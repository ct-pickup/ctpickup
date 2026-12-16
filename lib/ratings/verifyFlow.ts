import type { SendResult } from "@/lib/ratings/rowSave";

/**
 * Verify button on a Ratings row: ask, confirm, then call the existing admin route POST /api/admin/tier (verification 'document', the value the mobile
 * approval uses). Nothing is sent until the admin confirms. A row only becomes verified when the server answered ok.
 */
export const VERIFY_URL = "/api/admin/tier";
export const VERIFY_VALUE = "document";

export const verifyPrompt = (name: string) => `Verify ${name}? This gives them the public Verified badge and lets their rating go above 3.0 stars.`;

export const VERIFY_MESSAGES = {
  noConnection: "No connection, so this player was not verified. Tap Verify to try again.",
  notAllowed: "This account is not allowed to verify players, so nothing was changed. Sign in as an admin and try again.",
  generic: "That did not work, so this player was not verified. Tap Verify to try again.",
  auditMissing: "Verified, but the history line could not be written. Tell the developer before you verify more players.",
} as const;

export type VerifyState = { status: "confirming" | "verifying" | "error"; message?: string };

export function verifyFailure(r: SendResult): string {
  if (r.status === 0) return VERIFY_MESSAGES.noConnection;
  if (r.status === 401 || r.status === 403) return VERIFY_MESSAGES.notAllowed;
  return VERIFY_MESSAGES.generic;
}

export type VerifierOptions = {
  send: (userId: string) => Promise<SendResult>;
  onStates: (states: Record<string, VerifyState>) => void;
  /** Called only after the server said ok. `note` is set when the history line failed. */
  onVerified: (userId: string, note: string | null) => void;
};

export function createVerifier(initial: VerifierOptions) {
  let opts = initial;
  let states: Record<string, VerifyState> = {};
  const busy = new Set<string>();
  const put = (id: string, s: VerifyState | null) => {
    const next = { ...states };
    if (s) next[id] = s;
    else delete next[id];
    states = next;
    opts.onStates(states);
  };
  return {
    /** The page passes its newest callbacks after every render. */
    update: (next: VerifierOptions) => {
      opts = next;
    },
    states: () => states,
    /** The Verify button: only opens the question. */
    ask: (id: string) => {
      if (busy.has(id)) return;
      put(id, { status: "confirming" });
    },
    cancel: (id: string) => {
      if (busy.has(id)) return;
      put(id, null);
    },
    confirm: async (id: string) => {
      if (busy.has(id) || states[id]?.status !== "confirming") return; // nothing happens unless the question is open
      busy.add(id);
      put(id, { status: "verifying" });
      let r: SendResult;
      try {
        r = await opts.send(id);
      } catch {
        r = { status: 0, json: null };
      }
      busy.delete(id);
      if (r.status !== 200 || r.json?.ok !== true) {
        put(id, { status: "error", message: verifyFailure(r) });
        return;
      }
      put(id, null);
      opts.onVerified(id, r.json.audit === false ? VERIFY_MESSAGES.auditMissing : null);
    },
  };
}
