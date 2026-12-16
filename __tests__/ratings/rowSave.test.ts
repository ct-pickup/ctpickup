import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SAVE_MESSAGES, createRowSaver, failureMessage, isNewValidValue, performSave, shouldSaveOnBlur, type RowState, type SendResult } from "@/lib/ratings/rowSave";

/** A fake server and page: records what was sent, what rows showed, and who got focus. */
function page(opts: { ratings?: Record<string, number | null>; reply?: (id: string, rating: number) => SendResult | Promise<SendResult> } = {}) {
  const ratings: Record<string, number | null> = { a: null, b: 3, ...opts.ratings };
  const sent: Array<[string, number]> = [];
  const seen: Array<[string, RowState["status"]]> = [];
  const focus: string[] = [];
  const saved: Array<[string, number]> = [];
  const saver = createRowSaver({
    send: async (id, rating) => {
      sent.push([id, rating]);
      return opts.reply ? opts.reply(id, rating) : { status: 200, json: { ok: true, changed: true, previous: ratings[id] ?? null, rating } };
    },
    current: (id) => ratings[id] ?? null,
    onRows: (rows) => {
      for (const [id, s] of Object.entries(rows)) if (seen.length === 0 || seen[seen.length - 1]![0] !== id || seen[seen.length - 1]![1] !== s.status) seen.push([id, s.status]);
    },
    onSaved: (id, rating) => {
      ratings[id] = rating;
      saved.push([id, rating]);
    },
    focusNext: (id) => focus.push(id),
  });
  return { saver, sent, seen, focus, saved, ratings };
}

describe("typing: dots, commas and bad input", () => {
  it("accepts 3.5 and 3,5 the same way", async () => {
    for (const typed of ["3.5", "3,5", " 3,5 ", "3.50"]) {
      const p = page();
      p.saver.edit("a", typed);
      await p.saver.button("a");
      expect(p.sent, typed).toEqual([["a", 3.5]]);
    }
  });
  it("a number outside the scale or not a number is an error and nothing is sent", async () => {
    for (const typed of ["", "abc", "0.4", "5.1", "3.555", "3,5,5"]) {
      const p = page();
      p.saver.edit("a", typed);
      await p.saver.button("a");
      expect(p.sent, typed).toEqual([]);
      expect(p.saver.rows().a!.status).toBe("error");
      expect(p.saver.rows().a!.message).toMatch(/^[A-Z].*\.$/);
    }
  });
});

describe("the Save button", () => {
  it("saves what is typed, shows Saving then saved with the Before value, and moves focus to the next row", async () => {
    const p = page({ ratings: { a: 2 } });
    p.saver.edit("a", "3.5");
    await p.saver.button("a");
    expect(p.sent).toEqual([["a", 3.5]]);
    expect(p.seen.map((s) => s[1])).toEqual(["idle", "saving", "saved"]);
    expect(p.saver.rows().a).toMatchObject({ status: "saved", text: "3.50", previous: 2 });
    expect(p.focus).toEqual(["a"]);
    expect(p.saved).toEqual([["a", 3.5]]);
  });
  it("Enter does exactly the same as the button", async () => {
    const e = page();
    const b = page();
    e.saver.edit("a", "4");
    b.saver.edit("a", "4");
    await e.saver.enter("a");
    await b.saver.button("a");
    expect(e.sent).toEqual(b.sent);
    expect(e.saver.rows()).toEqual(b.saver.rows());
    expect(e.focus).toEqual(["a"]);
  });
  it("tapping Save on an empty box asks for a number and sends nothing", async () => {
    const p = page();
    await p.saver.button("a");
    expect(p.sent).toEqual([]);
    expect(p.saver.rows().a).toMatchObject({ status: "error", message: "Type a rating, for example 3.5." });
  });
  it("Undo saves the Before value again", async () => {
    const p = page({ ratings: { a: 2 } });
    p.saver.edit("a", "3.5");
    await p.saver.button("a");
    await p.saver.undo("a", 2);
    expect(p.sent).toEqual([["a", 3.5], ["a", 2]]);
    expect(p.focus).toEqual(["a"]); // undo does not move focus on
  });
});

describe("tapping away (blur)", () => {
  it("saves a changed, valid value, and does not move focus", async () => {
    const p = page();
    p.saver.edit("a", "3.5");
    await p.saver.blur("a");
    expect(p.sent).toEqual([["a", 3.5]]);
    expect(p.saver.rows().a!.status).toBe("saved");
    expect(p.focus).toEqual([]);
  });
  it("does not save an empty box", async () => {
    const p = page();
    await p.saver.blur("a"); // never typed
    p.saver.edit("a", "   ");
    await p.saver.blur("a");
    expect(p.sent).toEqual([]);
  });
  it("does not save an unchanged value (typing the number the player already has)", async () => {
    const p = page({ ratings: { b: 3 } });
    p.saver.edit("b", "3");
    await p.saver.blur("b");
    p.saver.edit("b", "3,00");
    await p.saver.blur("b");
    expect(p.sent).toEqual([]);
  });
  it("does not save something that is not a rating, and shows no error for a half typed box", async () => {
    const p = page();
    p.saver.edit("a", "3.");
    await p.saver.blur("a");
    p.saver.edit("a", "9");
    await p.saver.blur("a");
    expect(p.sent).toEqual([]);
    expect(p.saver.rows().a!.status).toBe("idle");
  });
  it("a blur right after a save does not send again", async () => {
    const p = page();
    p.saver.edit("a", "3.5");
    await p.saver.button("a");
    await p.saver.blur("a"); // the box now shows 3.50, which is the player's rating
    expect(p.sent).toHaveLength(1);
  });
  it("tapping Save while the tap-away save is still running sends once", async () => {
    let release!: (r: SendResult) => void;
    const p = page({ reply: () => new Promise<SendResult>((res) => (release = res)) });
    p.saver.edit("a", "3.5");
    const blurred = p.saver.blur("a");
    await p.saver.button("a"); // the click that caused the blur
    await p.saver.enter("a");
    release({ status: 200, json: { ok: true, rating: 3.5, previous: null } });
    await blurred;
    expect(p.sent).toHaveLength(1);
  });
  it("shouldSaveOnBlur and isNewValidValue agree", () => {
    expect(isNewValidValue("3.5", null)).toBe(true);
    expect(isNewValidValue("3.5", 3.5)).toBe(false);
    expect(isNewValidValue("3,5", 3.5)).toBe(false);
    expect(isNewValidValue("3.51", 3.5)).toBe(true);
    expect(isNewValidValue("", 3.5)).toBe(false);
    expect(shouldSaveOnBlur("3.5", null, { text: "3.5", status: "saving" })).toBe(false);
  });
});

describe("errors are shown, never as saved", () => {
  const cases: Array<[string, SendResult, RegExp]> = [
    ["network error", { status: 0, json: null }, /No connection, so this was not saved/],
    ["not signed in", { status: 401, json: { error: "x" } }, /not allowed to rate players, so this was not saved/],
    ["not an admin", { status: 403, json: { error: "Forbidden" } }, /not allowed to rate players/],
    ["server says no with a sentence", { status: 404, json: { error: "That player was not found." } }, /^That player was not found\.$/],
    ["server error without a sentence", { status: 500, json: null }, /That did not save/],
    ["a 200 that is not ok", { status: 200, json: { ok: false } }, /That did not save/],
    ["a 200 with no rating", { status: 200, json: { ok: true } }, /That did not save/],
  ];
  for (const [name, reply, msg] of cases) {
    it(`${name}: the row shows the message, is not saved, keeps the number, and the list is not updated`, async () => {
      const p = page({ reply: () => reply });
      p.saver.edit("a", "3.5");
      await p.saver.button("a");
      const row = p.saver.rows().a!;
      expect(row.status).toBe("error");
      expect(row.message).toMatch(msg);
      expect(row.text).toBe("3.5");
      expect(p.saved).toEqual([]);
      expect(p.focus).toEqual([]);
      expect(p.seen.map((s) => s[1])).not.toContain("saved");
    });
  }
  it("a request that throws is a network error", async () => {
    const out = await performSave({ text: "3.5", send: async () => { throw new Error("boom"); }, setState: () => undefined });
    expect(out.ok).toBe(false);
  });
  it("the error stays until the next try, and a good retry clears it", async () => {
    let ok = false;
    const p = page({ reply: (_id, rating) => (ok ? { status: 200, json: { ok: true, rating, previous: null } } : { status: 0, json: null }) });
    p.saver.edit("a", "3.5");
    await p.saver.button("a");
    expect(p.saver.rows().a!.status).toBe("error");
    await p.saver.blur("a"); // tapping elsewhere does not clear it
    expect(p.saver.rows().a!.status).not.toBe("saved");
    ok = true;
    await p.saver.button("a");
    expect(p.saver.rows().a).toMatchObject({ status: "saved", text: "3.50" });
  });
  it("failureMessage is plain words for each case", () => {
    expect(failureMessage({ status: 0, json: null })).toBe(SAVE_MESSAGES.noConnection);
    expect(failureMessage({ status: 403, json: null })).toBe(SAVE_MESSAGES.notAllowed);
    for (const m of Object.values(SAVE_MESSAGES)) expect(m).not.toMatch(/\b(403|401|500|null|undefined|forbidden)\b/i);
  });
});

describe("the row on the page", () => {
  // The page has no browser test setup, so check the pieces a phone needs are really in the row component.
  const src = readFileSync(new URL("../../app/admin/ratings/RatingRow.tsx", import.meta.url), "utf8");
  it("has a Save button with a big tap target wired to the save, a blur handler, and the decimal keypad", () => {
    expect(src).toMatch(/inputMode="decimal"/);
    expect(src).toMatch(/onBlur=\{props\.onBlur\}/);
    expect(src).toMatch(/<button[^>]*type="button"[\s\S]*?onClick=\{props\.onSave\}[\s\S]*?min-h-\[48px\]/);
    expect(src).toMatch(/Saving\.\.\./);
    expect(src).toMatch(/text-coral-text/); // errors are red
    expect(src).toMatch(/e\.key === "Enter"/); // desktop Enter still works
  });
  it("both tabs use the same row and the same saver", () => {
    for (const f of ["RatingsClient.tsx", "AllPlayersPanel.tsx"]) {
      const t = readFileSync(new URL(`../../app/admin/ratings/${f}`, import.meta.url), "utf8");
      expect(t).toMatch(/<RatingRow/);
      expect(t).toMatch(/useRowSaver/);
      expect(t).toMatch(/onSave=\{\(\) => void saver\.button/);
      expect(t).toMatch(/onBlur=\{\(\) => void saver\.blur/);
    }
  });
});
