import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SQL_TESTS_ENABLED, uuid } from "./harness";
import { pgClient, psqlExec, psqlScript } from "./pgClient";

const h = vi.hoisted(() => ({ pushes: [] as unknown[] }));
vi.mock("@/lib/push/sendExpoPush", () => ({
  sendPushToUsers: async (_a: unknown, ids: string[], msg: unknown) => {
    h.pushes.push({ ids, msg });
    return { tokens: ids.length };
  },
}));
vi.mock("@/lib/chat/tournamentTeamRoom", () => ({ addUserToTournamentTeamRoom: async () => undefined, ensureTournamentTeamRoom: async () => null }));

import { applyPasteRoster, previewPasteRoster } from "../../lib/tournament/pasteRosterServer";

/**
 * Paste roster against the production shaped scratch tables with production's real status rule: the add, and every refusal (already on the
 * team, the captain, another team, several accounts, no account, one name, roster full, closed team, wrong team name).
 */
const T = uuid(4700);
const CAP_A = uuid(4701);
const CAP_B = uuid(4702);
const CAP_C = uuid(4703);
const ADMIN = uuid(4710);
const CAPT = (i: number) => uuid(4720 + i);
const P = (i: number) => uuid(4740 + i);
const ALL = [ADMIN, CAPT(0), CAPT(1), CAPT(2), ...Array.from({ length: 30 }, (_, i) => P(i))];
const q = (sql: string) => psqlExec(sql);
const one = (sql: string) => q(sql).out;
const PRODUCTION_STATUS_RULE = `alter table public.tournament_captains drop constraint if exists tournament_captains_status_check;
alter table public.tournament_captains add constraint tournament_captains_status_check
  check (status = any (array['claim_submitted','payment_pending','payment_received','roster_pending','verification_in_progress','flagged_for_review','confirmed','released_expired','cancelled']));`;

function wipe() {
  q(`delete from public.admin_audit_log where detail->>'tournament_id' = '${T}'`);
  q(`delete from public.tournament_roster where tournament_id = '${T}'`);
  q(`delete from public.tournament_captains where tournament_id = '${T}'`);
  q(`delete from public.tournaments where id = '${T}'`);
  q(`delete from public.profiles where id in (${ALL.map((i) => `'${i}'`).join(",")})`);
  q(`delete from auth.users where id in (${ALL.map((i) => `'${i}'`).join(",")})`);
}
const people: Array<[string, string, string, string]> = [
  [P(0), "Gabriel", "Chavez", "gabrielchavez"],
  [P(1), "Samuel", "Davis", "samueldavis"],
  [P(2), "Tony", "Recinos", "tonyrecinos"],
  [P(3), "Alex", "Vaz", "alexvaz1"],
  [P(4), "Alex", "Vaz", "alexvaz2"],
  [P(5), "Tristan", "Gonzalez", "tristanjgonzalez"],
  [P(6), "Abraham", "Okafor", "abrahamokafor"],
  [P(7), "Mohammed", "Kane", "mohammedkane"],
  [P(8), "Dee", "OnBetas", "deebetas"],
  [P(9), "Eli", "Invited", "eliinvited"],
];

function reset() {
  wipe();
  psqlScript(PRODUCTION_STATUS_RULE);
  // columns production has that the scratch base lacks (all additive, safe to repeat)
  q("alter table public.tournament_captains add column if not exists expected_players int, add column if not exists captain_verified boolean, add column if not exists claim_submitted_at timestamptz, add column if not exists players_paid int");
  q("alter table public.tournaments add column if not exists max_teams int, add column if not exists canceled_at timestamptz");
  q(`insert into auth.users (id) values ${ALL.map((i) => `('${i}')`).join(",")} on conflict do nothing`);
  const prof = [[ADMIN, "Ada", "Admin", "ada", true], [CAPT(0), "Cora", "Alpha", "coraa", false], [CAPT(1), "Bea", "Beta", "beab", false], [CAPT(2), "Cy", "Closed", "cyc", false]] as const;
  q(`insert into public.profiles (id, approved, is_admin, first_name, last_name, username) values ${prof.map((p) => `('${p[0]}', true, ${p[4]}, '${p[1]}', '${p[2]}', '${p[3]}')`).join(",")}, ${people.map((p) => `('${p[0]}', true, false, '${p[1]}', '${p[2]}', '${p[3]}')`).join(",")} on conflict (id) do nothing`);
  q(`insert into public.tournaments (id, title, slug, is_active) values ('${T}', 'Paste Cup', 'paste-sql', true)`);
  const ins = q(`insert into public.tournament_captains (id, tournament_id, user_id, team_name, captain_name, status, expected_players, captain_verified) values
    ('${CAP_A}', '${T}', '${CAPT(0)}', 'Alphas', 'Cora Alpha', 'claim_submitted', 5, true),
    ('${CAP_B}', '${T}', '${CAPT(1)}', 'Betas', 'Bea Beta', 'claim_submitted', 5, true),
    ('${CAP_C}', '${T}', '${CAPT(2)}', 'Closed FC', 'Cy Closed', 'cancelled', 5, true)`);
  if (!ins.ok) throw new Error(ins.err);
  q(`insert into public.tournament_roster (tournament_id, captain_id, user_id, status) values ('${T}', '${CAP_B}', '${P(8)}', 'accepted'), ('${T}', '${CAP_A}', '${P(9)}', 'invited')`);
}

const admin = () => pgClient();
const run = (text: string, picks?: Record<string, string>) => applyPasteRoster(admin(), { actorId: ADMIN, tournamentId: T, text, picks });
const prev = (text: string, picks?: Record<string, string>) => previewPasteRoster(admin(), { actorId: ADMIN, tournamentId: T, text, picks });
const rosterA = () => one(`select coalesce(string_agg(user_id || ':' || status, ',' order by user_id), '') from public.tournament_roster where captain_id = '${CAP_A}'`);
const audits = (action: string) => Number(one(`select count(*) from public.admin_audit_log where action = '${action}' and detail->>'tournament_id' = '${T}'`));

describe.skipIf(!SQL_TESTS_ENABLED)("paste roster (real Postgres, production's status rule)", () => {
  beforeEach(() => {
    h.pushes.length = 0;
    reset();
  });
  afterEach(wipe);

  it("a non-admin is refused and nothing is written", async () => {
    const r = await applyPasteRoster(admin(), { actorId: CAPT(0), tournamentId: T, text: "Alphas\nGabriel Chavez" });
    expect(r).toMatchObject({ ok: false, status: 403 });
    expect(rosterA()).toBe(`${P(9)}:invited`);
  });

  it("adds accented, nickname and invited players as accepted, with an audit line each and one for the bulk action, no push", async () => {
    const r = await run("Alphas\nGabriel Chávez\nSam Davis\nAntony \"Tony\" Recinos\nEli Invited");
    expect(r).toMatchObject({ ok: true, data: { added: 4, failed: 0 } });
    expect(rosterA().split(",").sort()).toEqual([`${P(0)}:accepted`, `${P(1)}:accepted`, `${P(2)}:accepted`, `${P(9)}:accepted`].sort());
    expect(audits("admin_add_roster_player")).toBe(4);
    expect(audits("admin_paste_roster")).toBe(1);
    expect(h.pushes).toEqual([]);
  });

  it("is safe to paste the same text again: nothing new, no extra history lines", async () => {
    const text = "Alphas\nGabriel Chavez\nSam Davis";
    await run(text);
    const again = await run(text);
    expect(again).toMatchObject({ ok: true, data: { added: 0, failed: 0 } });
    expect(Number(one(`select count(*) from public.tournament_roster where captain_id = '${CAP_A}'`))).toBe(3);
    expect(audits("admin_add_roster_player")).toBe(2);
    expect(audits("admin_paste_roster")).toBe(1);
  });

  it("every refusal, with nothing written for those lines", async () => {
    const r = await prev("Alphas\nCora Alpha\nDee OnBetas\nAlex Vaz\nNobody Known\nAbraham\nMo Kane\n\nClosed FC\nGabriel Chavez\n\nBetaz\nSam Davis");
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const byTyped = Object.fromEntries(r.data.preview.rows.map((x) => [x.typed, x]));
    expect(byTyped["Cora Alpha"]!.status).toBe("already_on_team");
    expect(byTyped["Dee OnBetas"]).toMatchObject({ status: "other_team", other_team: "Betas" });
    expect(byTyped["Alex Vaz"]!.status).toBe("several_accounts");
    expect(byTyped["Nobody Known"]!.status).toBe("no_account");
    expect(byTyped["Abraham"]!.status).toBe("one_name");
    expect(byTyped["Mo Kane"]!.status).toBe("will_add");
    expect(byTyped["Gabriel Chavez"]!.status).toBe("team_closed");
    expect(byTyped["Sam Davis"]!.status).toBe("team_not_found");
    expect(r.data.preview.available_teams).toEqual(expect.arrayContaining(["Alphas", "Betas", "Closed FC"]));
    expect(rosterA()).toBe(`${P(9)}:invited`);
    const done = await run("Alphas\nCora Alpha\nDee OnBetas\nAlex Vaz\nNobody Known\nAbraham\nMo Kane");
    expect(done).toMatchObject({ ok: true, data: { added: 1 } });
    expect(rosterA().split(",").sort()).toEqual([`${P(7)}:accepted`, `${P(9)}:invited`].sort());
    expect(Number(one(`select count(*) from public.tournament_roster where captain_id = '${CAP_B}'`))).toBe(1);
  });

  it("Tristan Gonzales is offered the account Tristan Gonzalez (tristanjgonzalez); it is added only after the admin picks it", async () => {
    const r = await prev("Alphas\nTristan Gonzales");
    if (!r.ok) throw new Error("preview failed");
    expect(r.data.preview.rows[0]).toMatchObject({ status: "no_account" });
    expect(r.data.preview.rows[0]!.suggestions![0]).toMatchObject({ user_id: P(5), username: "tristanjgonzalez" });
    expect((await run("Alphas\nTristan Gonzales")).ok && rosterA().includes(P(5))).toBe(false);
    const picked = await run("Alphas\nTristan Gonzales", { "2": P(5) });
    expect(picked).toMatchObject({ ok: true, data: { added: 1 } });
    expect(rosterA()).toContain(`${P(5)}:accepted`);
  });

  it("stops at the cap of 10: the 10th player (captain plus 9) is the last, the rest are 'roster full' and the database agrees", async () => {
    q(`insert into public.profiles (id, approved, first_name, last_name, username) select '${uuid(4800)}'::uuid, true, 'Z', 'Z', 'z' where false`);
    const extra = Array.from({ length: 12 }, (_, i) => uuid(4800 + i));
    q(`insert into auth.users (id) values ${extra.map((i) => `('${i}')`).join(",")} on conflict do nothing`);
    q(`insert into public.profiles (id, approved, first_name, last_name, username) values ${extra.map((id, i) => `('${id}', true, 'Fill', 'Man${String.fromCharCode(65 + i)}', 'fillman${i}')`).join(",")}`);
    const lines = extra.map((_, i) => `Fill Man${String.fromCharCode(65 + i)}`);
    const r = await prev(["Alphas", ...lines].join("\n"));
    if (!r.ok) throw new Error("preview failed");
    // Alphas already has the captain plus the invited Eli: 8 more places
    expect(r.data.preview.counts.will_add).toBe(8);
    expect(r.data.preview.counts.roster_full).toBe(4);
    const done = await run(["Alphas", ...lines].join("\n"));
    expect(done).toMatchObject({ ok: true, data: { added: 8, failed: 0 } });
    expect(Number(one(`select count(*) from public.tournament_roster where captain_id = '${CAP_A}'`))).toBe(9);
    q(`delete from public.tournament_roster where tournament_id = '${T}'`);
    q(`delete from public.profiles where id in (${extra.map((i) => `'${i}'`).join(",")})`);
    q(`delete from auth.users where id in (${extra.map((i) => `'${i}'`).join(",")})`);
  });
});
