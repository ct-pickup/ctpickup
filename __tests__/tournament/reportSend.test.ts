import { describe, expect, it } from "vitest";
import { sendReport } from "@/lib/tournament/reportSend";

const reply = (status: number, body: unknown) => async () => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe("sendReport: success is shown only when the server confirmed it", () => {
  it("a lost connection is 'not sent yet', and says the score is kept", async () => {
    const r = await sendReport(async () => { throw new TypeError("Failed to fetch"); }, "/x", {});
    expect(r).toMatchObject({ kind: "not_sent" });
    expect(r.kind === "not_sent" && r.message).toMatch(/NOT SENT YET.*no connection.*saved on this phone/);
  });
  it("a server error, a bad reply and an unreadable reply are 'not sent yet'", async () => {
    for (const f of [reply(500, { error: "boom" }), reply(503, { error: "Score reporting is not switched on yet." }), reply(200, { ok: false }), reply(200, {}), reply(200, { ok: true }), async () => ({ ok: true, status: 200, json: async () => { throw new Error("not json"); } })]) {
      const r = await sendReport(f, "/x", {});
      expect(r.kind).toBe("not_sent");
    }
  });
  it("carries the server's own plain-words reason", async () => {
    const r = await sendReport(reply(400, { error: "Your team scored 3 goals but only 2 scorers are picked." }), "/x", {});
    expect(r.kind === "not_sent" && r.message).toContain("Your team scored 3 goals but only 2 scorers are picked.");
  });
  it("is sent only for ok: true with a status", async () => {
    expect(await sendReport(reply(200, { ok: true, status: "sent" }), "/x", {})).toEqual({ kind: "sent", status: "sent" });
    expect(await sendReport(reply(200, { ok: true, status: "confirmed" }), "/x", {})).toEqual({ kind: "sent", status: "confirmed" });
  });
  it("a match that is already confirmed is 'locked', not an error to retry", async () => {
    expect(await sendReport(reply(409, { code: "confirmed", error: "This match is already confirmed." }), "/x", {})).toMatchObject({ kind: "locked" });
    expect(await sendReport(reply(409, { code: "confirming", error: "being confirmed" }), "/x", {})).toMatchObject({ kind: "locked" });
    expect((await sendReport(reply(409, { code: "other" }), "/x", {})).kind).toBe("not_sent");
  });
  it("sends the same body every time it is tried, so a retry is the same request", async () => {
    const seen: string[] = [];
    const f = async (_u: string, init: { body: string }) => { seen.push(init.body); return { ok: false, status: 500, json: async () => ({}) }; };
    const body = { match_id: "m", own_score: 2, client_seq: 7 };
    await sendReport(f as never, "/x", body);
    await sendReport(f as never, "/x", body);
    expect(seen[0]).toBe(seen[1]);
  });
});
