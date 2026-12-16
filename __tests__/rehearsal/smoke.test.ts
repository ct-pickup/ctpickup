import "./mocks";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { REHEARSAL_ENABLED, psql, startStack, stopStack, token, uid } from "./stack";

describe.skipIf(!REHEARSAL_ENABLED)("stack smoke", () => {
  beforeAll(startStack);
  afterAll(stopStack);
  it("admin can create a tournament through the real route", async () => {
    psql(`truncate public.tournaments cascade; insert into auth.users (id) values ('${uid(1)}') on conflict do nothing; insert into public.profiles (id, approved, is_admin) values ('${uid(1)}', true, true) on conflict (id) do update set is_admin = true;`);
    const { POST } = await import("@/app/api/admin/tournaments/route");
    const res = await POST(new Request("http://x/api/admin/tournaments", { method: "POST", headers: { authorization: `Bearer ${token(uid(1))}`, "content-type": "application/json" }, body: JSON.stringify({ action: "create", title: "Smoke Cup", target_teams: 10, official_threshold: 8, max_teams: 12, start_at: "2026-12-30T10:00" }) }));
    const j = await res.json();
    expect(res.status, JSON.stringify(j)).toBe(200);
    expect(psql("select to_char(start_at at time zone 'America/New_York','HH24:MI') from public.tournaments")).toEqual(["10:00"]);
  });
});
