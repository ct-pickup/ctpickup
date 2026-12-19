import type { SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { setTiebreakRule } from "@/lib/tournament/adminTournamentSettings";
import { importGroupSchedule } from "@/lib/tournament/importGroupSchedule";

/** A client for a signed-in person who is NOT an admin. Any read other than the admin check, and any write, fails the test. */
function nonAdmin(): { client: SupabaseClient; touched: string[] } {
  const touched: string[] = [];
  const client = {
    from(table: string) {
      touched.push(table);
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        in: () => chain,
        maybeSingle: async () => ({ data: table === "profiles" ? { is_admin: false } : null, error: null }),
        insert: () => {
          throw new Error(`a non-admin write to ${table}`);
        },
        update: () => {
          throw new Error(`a non-admin write to ${table}`);
        },
        delete: () => {
          throw new Error(`a non-admin write to ${table}`);
        },
      };
      return chain;
    },
    rpc: () => {
      throw new Error("a non-admin rpc");
    },
  } as unknown as SupabaseClient;
  return { client, touched };
}

describe("the schedule import and the tiebreaker setting are admin only, checked again in the code itself", () => {
  it("a non-admin cannot import a schedule: refused, nothing read or written beyond the admin check", async () => {
    const { client, touched } = nonAdmin();
    const r = await importGroupSchedule(client, { actorId: "u1", tournamentId: "t1", text: "10:00,1,A,B", confirmWipe: true });
    expect(r).toMatchObject({ ok: false, status: 403, code: "forbidden" });
    expect(touched).toEqual(["profiles"]);
  });

  it("a missing actor is refused too", async () => {
    const { client } = nonAdmin();
    expect(await importGroupSchedule(client, { actorId: "", tournamentId: "t1", text: "x" })).toMatchObject({ ok: false, status: 403 });
  });

  it("a non-admin cannot change the tiebreaker", async () => {
    const { client, touched } = nonAdmin();
    const r = await setTiebreakRule(client, { actorId: "u1", tournamentId: "t1", rule: "frost_cup" });
    expect(r).toMatchObject({ ok: false, status: 403, code: "forbidden" });
    expect(touched).toEqual(["profiles"]);
  });
});
