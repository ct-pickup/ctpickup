/**
 * What the report page does with a send, as a function so it can be tested without a phone. The rule: the page only ever says "sent"
 * when the server said ok. A lost connection, a server error, or anything unexpected is "not sent yet", and the typed score stays.
 */

export type SendResult =
  | { kind: "sent"; status: string }
  /** The server saw the report and refused it because the match is already confirmed (or being confirmed): the typed score is dropped. */
  | { kind: "locked"; message: string }
  | { kind: "not_sent"; message: string };

type FetchLike = (url: string, init: { method: "POST"; headers: Record<string, string>; body: string; cache: "no-store" }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export async function sendReport(fetchFn: FetchLike, url: string, body: unknown): Promise<SendResult> {
  let res: Awaited<ReturnType<FetchLike>>;
  try {
    res = await fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  } catch {
    return { kind: "not_sent", message: "NOT SENT YET. There is no connection. Your score is saved on this phone. Tap Send again when you have signal." };
  }
  const json = (await res.json().catch(() => null)) as { ok?: unknown; status?: unknown; error?: unknown; code?: unknown } | null;
  const said = typeof json?.error === "string" ? json.error : "";
  if (res.status === 409 && (json?.code === "confirmed" || json?.code === "confirming")) {
    return { kind: "locked", message: said || "This match is already confirmed." };
  }
  if (res.ok && json?.ok === true && typeof json.status === "string") return { kind: "sent", status: json.status };
  return { kind: "not_sent", message: `NOT SENT YET. ${said || "Something went wrong."} Your score is still here. Tap Send to try again.` };
}
