import { describe, expect, it } from "vitest";
import { FROST_CUP_SCHEDULE, FROST_CUP_TEAMS } from "../fixtures/frostCupSchedule";
import { MAX_PROBLEMS_LISTED, normalizeTeamName, parseClock, parseScheduleText, planGroupSchedule } from "@/lib/tournament/groupSchedule";
import { scheduleDate } from "@/lib/tournament/importGroupSchedule";

const teams = FROST_CUP_TEAMS.map((name, i) => ({ id: `team-${i}`, name }));
const idOf = (name: string) => teams.find((t) => t.name === name)!.id;
const small = [{ id: "a", name: "Alpha" }, { id: "b", name: "Bravo" }, { id: "c", name: "Charlie" }];

describe("the Frost Cup schedule fixture", () => {
  const r = planGroupSchedule(FROST_CUP_SCHEDULE, teams);

  it("is valid: 33 matches, 11 teams, 9 time slots on 4 fields, every team plays 6 different opponents", () => {
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.summary).toEqual({ matches: 33, slots: 9, fields: 4, teams: 11, games_min: 6, games_max: 6, opponents_min: 6, opponents_max: 6, first_time: "10:00", last_time: "11:20" });
    expect(r.warnings).toEqual([]);
    expect(r.teams_missing).toEqual([]);
    expect(r.unmatched_names).toEqual([]);
  });

  it("keeps the order written: time, then field; match_number and slot follow it", () => {
    expect(r.matches.map((m) => m.match_number)).toEqual(Array.from({ length: 33 }, (_, i) => i + 1));
    expect(r.matches[0]).toEqual({ match_number: 1, slot: 1, time: "10:00", field: 1, team_a_id: idOf("Mozz FC"), team_b_id: idOf("Dawgs FC") });
    expect(r.matches[3]).toMatchObject({ slot: 1, field: 4, team_a_id: idOf("Webbs Wheelhouse v1"), team_b_id: idOf("Athletic Club Rock Throwers") });
    expect(r.matches[4]).toMatchObject({ slot: 2, time: "10:10", field: 1 });
    expect(r.matches[32]).toEqual({ match_number: 33, slot: 9, time: "11:20", field: 4, team_a_id: idOf("Taka Taka"), team_b_id: idOf("Tuttle FC") });
    const slots = r.matches.map((m) => m.slot);
    expect([...slots].sort((a, b) => a - b)).toEqual(slots);
  });

  it("no team twice in a slot, no field twice in a slot, no pair twice (checked again here, independently)", () => {
    const inSlot = new Set<string>();
    const fieldSlot = new Set<string>();
    const pairs = new Set<string>();
    for (const m of r.matches) {
      for (const t of [m.team_a_id, m.team_b_id]) {
        expect(inSlot.has(`${m.slot}|${t}`)).toBe(false);
        inSlot.add(`${m.slot}|${t}`);
      }
      expect(fieldSlot.has(`${m.slot}|${m.field}`)).toBe(false);
      fieldSlot.add(`${m.slot}|${m.field}`);
      const key = [m.team_a_id, m.team_b_id].sort().join("|");
      expect(pairs.has(key)).toBe(false);
      pairs.add(key);
    }
    expect(pairs.size).toBe(33);
  });

  it("works with Windows line endings, blank lines, comments and a header line", () => {
    const text = `time, field, team a, team b\r\n# a comment\r\n\r\n${FROST_CUP_SCHEDULE.replace(/\n/g, "\r\n")}\r\n`;
    expect(planGroupSchedule(text, teams)).toMatchObject({ ok: true, summary: { matches: 33 } });
  });
});

describe("matching names to approved teams", () => {
  it("ignores capital letters, extra spaces and curly quotes, and nothing else", () => {
    expect(normalizeTeamName("  Webbs   WHEELHOUSE v1 ")).toBe("webbs wheelhouse v1");
    expect(normalizeTeamName("O’Brien’s")).toBe("o'brien's");
    const r = planGroupSchedule("10:00, 1,  alpha ,  BRAVO", small);
    expect(r.matches[0]).toMatchObject({ team_a_id: "a", team_b_id: "b" });
  });

  it("a name that matches no approved team is reported and NEVER guessed (even a one-letter slip)", () => {
    const r = planGroupSchedule("10:00,1,Alpha,Bravo\n10:10,1,Alpah,Charlie", small);
    expect(r.ok).toBe(false);
    expect(r.unmatched_names).toEqual(["Alpah"]);
    expect(r.problems.join("\n")).toContain('Line 2: "Alpah" does not match any approved team. Nothing was guessed.');
    expect(r.matches.some((m) => m.team_a_id === "a" && m.team_b_id === "c")).toBe(false);
  });

  it("a name shared by two approved teams is refused, not picked", () => {
    const r = planGroupSchedule("10:00,1,Alpha,Bravo", [...small, { id: "a2", name: "alpha" }]);
    expect(r.ok).toBe(false);
    expect(r.problems.join("\n")).toMatch(/matches 2 approved teams/);
  });

  it("an approved team that is in no line is reported, and the schedule is refused", () => {
    const r = planGroupSchedule("10:00,1,Alpha,Bravo", small);
    expect(r.ok).toBe(false);
    expect(r.teams_missing).toEqual(["Charlie"]);
    expect(r.problems.join("\n")).toContain("These approved teams are not in the schedule: Charlie");
  });
});

describe("what makes a schedule invalid (every problem is listed with its line)", () => {
  const bad = (text: string) => planGroupSchedule(text, small);
  const has = (r: ReturnType<typeof bad>, part: string) => expect(r.problems.join("\n")).toContain(part);

  it("a team twice in one slot", () => {
    const r = bad("10:00,1,Alpha,Bravo\n10:00,2,Alpha,Charlie");
    expect(r.ok).toBe(false);
    has(r, "Line 2: Alpha is already playing at 10:00 (line 1).");
  });

  it("a field twice in one slot", () => {
    const r = bad("10:00,1,Alpha,Bravo\n10:00,1,Charlie,Alpha");
    expect(r.ok).toBe(false);
    has(r, "Line 2: field 1 is already used at 10:00 (line 1).");
  });

  it("a pair that meets twice, in either order", () => {
    const r = bad("10:00,1,Alpha,Bravo\n10:10,1,Bravo,Alpha\n10:20,1,Alpha,Charlie");
    expect(r.ok).toBe(false);
    has(r, "Line 2: Bravo v Alpha is already in the schedule (line 1). Each pair plays once.");
  });

  it("a team playing itself", () => {
    const r = bad("10:00,1,Alpha,alpha");
    expect(r.ok).toBe(false);
    has(r, "Line 1: Alpha cannot play itself.");
  });

  it("a bad time, a bad field, the wrong number of parts, a comma inside a name", () => {
    const r = bad("25:00,1,Alpha,Bravo\n10:00,0,Alpha,Bravo\n10:00,9,Alpha,Bravo\n10:00,x,Alpha,Bravo\n10:00,1,Alpha\n10:00,1,Al,pha,Bravo\n10:75,1,Alpha,Bravo");
    expect(r.ok).toBe(false);
    has(r, 'Line 1: "25:00" is not a time');
    has(r, "Line 2: the field must be a whole number from 1 to 8");
    has(r, "Line 3: the field must be a whole number from 1 to 8");
    has(r, 'Line 4: the field must be a whole number from 1 to 8, not "x"');
    has(r, "Line 5: write it as time, field, team A, team B");
    has(r, "Line 6: write it as time, field, team A, team B");
    has(r, 'Line 7: "10:75" is not a time');
  });

  it("an empty schedule", () => {
    for (const t of ["", "   \n\n", "# nothing\n"]) {
      const r = bad(t);
      expect(r.ok).toBe(false);
      has(r, "The schedule is empty");
    }
  });

  it("lists many problems but says how many more there are", () => {
    const lines = Array.from({ length: 40 }, (_, i) => `10:00,1,Nope${i},Alpha`).join("\n");
    const r = bad(lines);
    expect(r.problems.length).toBe(MAX_PROBLEMS_LISTED);
    expect(r.more_problems).toBeGreaterThan(0);
  });

  it("a team that plays a different number of games is a warning, not a refusal", () => {
    const r = bad("10:00,1,Alpha,Bravo\n10:10,1,Alpha,Charlie");
    expect(r.ok).toBe(true);
    expect(r.warnings.join(" ")).toMatch(/different numbers of games \(1 to 2\)/);
  });
});

describe("times and the date", () => {
  it("reads 24-hour and AM/PM times", () => {
    expect(parseClock("10:00")).toBe(600);
    expect(parseClock("9:05")).toBe(545);
    expect(parseClock("10:00 AM")).toBe(600);
    expect(parseClock("1:05 pm")).toBe(13 * 60 + 5);
    expect(parseClock("12:00 AM")).toBe(0);
    expect(parseClock("12:30 PM")).toBe(12 * 60 + 30);
    for (const bad of ["", "10", "10:60", "24:00", "13:00 PM", "0:30 AM", "ten"]) expect(parseClock(bad)).toBeNull();
  });

  it("the page splits text lines the same way for commas and tabs", () => {
    expect(parseScheduleText("10:00\t1\tAlpha\tBravo").lines).toHaveLength(1);
  });

  it("the date of play is the one given, else the tournament's start date in Eastern (not UTC)", () => {
    expect(scheduleDate("2026-12-22", null)).toBe("2026-12-22");
    expect(scheduleDate("", "2026-12-22T15:00:00Z")).toBe("2026-12-22");
    // 11 pm Eastern on the 21st is already the 22nd in UTC
    expect(scheduleDate("", "2026-12-22T04:00:00Z")).toBe("2026-12-21");
    expect(scheduleDate("22/12/2026", "2026-12-22T15:00:00Z")).toBeNull();
    expect(scheduleDate("", null)).toBeNull();
  });
});
