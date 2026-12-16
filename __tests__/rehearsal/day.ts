/* eslint-disable @typescript-eslint/no-explicit-any -- route responses are untyped JSON; the harness reads them loosely on purpose */
import { performance } from "node:perf_hooks";
import { lit, psql, pushes, requestLog, token, uid, type Push } from "./stack";

/** Everything a scenario needs to drive the real routes: users, calls (with counting and timing), independent checks. */

export type Cfg = {
  name: string;
  /** Teams that end up paid and drawn. */
  teams: number;
  /** Players on each team, captain included. */
  rosterSize: number;
  groups: number;
  meetings: 1 | 2;
  /** Group layout the admin sets, for example "5,5". */
  layout: string;
  /** The tournament is created with this max, then the admin may raise it before claims. */
  createMax: number;
  setMax?: number;
  rated?: boolean;
  seed: number;
};

export const ADMIN = uid(1);
export const SLUG = "rehearsal-cup";
export const FIRST = ["Sam", "Alex", "Jordan", "Taylor", "Casey", "Riley", "Morgan", "Jamie", "Drew", "Quinn", "Avery", "Blake", "Cameron", "Devon", "Emerson", "Finley", "Harper", "Hayden", "Jesse", "Kai", "Logan", "Mason", "Noel", "Parker", "Reese", "Rowan", "Sage", "Skyler", "Tatum", "Toby"];
export const LAST = ["Anders", "Brooks", "Cruz", "Diaz", "Evans", "Foster", "Gomez", "Hughes", "Ito", "Jones", "Khan", "Lopez", "Moore", "Nguyen", "Ortiz", "Patel", "Quinn", "Rivera", "Singh", "Tran", "Underwood", "Vega", "Wong", "Xu", "Young", "Zhang"];

export type Person = { id: string; first: string; last: string; ig: string; username: string; score: number; display: string; short: string };

export function person(n: number, scoreRng: () => number): Person {
  const first = FIRST[n % FIRST.length]!;
  const last = LAST[Math.floor(n / FIRST.length) % LAST.length]!;
  const score = Math.round(25 + scoreRng() * 60); // exact rating, 25..85 (never shown to anyone)
  return { id: uid(10000 + n), first, last, ig: `ig_handle_${n}`, username: `user${n}`, score, display: `${first} ${last}`, short: `${first} ${last[0]}.` };
}

export function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

export const q = <T = Record<string, unknown>>(sql: string): T[] => {
  const out = psql(sql);
  return out.length ? (JSON.parse(out[0]!) as T[]) ?? [] : [];
};

export function resetWorld(): void {
  psql(`
    truncate public.tournaments, public.chat_rooms, public.user_push_devices, public.user_waiver_acceptance, public.admin_audit_log, public.tournament_match_runs, public.tournament_match_rating, public.tournament_rating_days restart identity cascade;
    truncate public.pickup_runs, public.tier_sessions, public.rating_events, public.rating_result_adjustments, public.session_attendance cascade;
    delete from public.profiles; delete from auth.users;
    delete from public.player_ratings;
  `);
}

export function seedPeople(people: Person[]): void {
  const rows = (f: (p: Person) => string) => people.map(f).join(",");
  psql(`
    insert into auth.users (id) values ${rows((p) => `('${p.id}')`)} on conflict do nothing;
    insert into public.profiles (id, approved, is_admin, first_name, last_name, username, instagram, nearest_venue, zip_code, max_drive_minutes) values
      ${rows((p) => `('${p.id}', true, false, ${lit(p.first)}, ${lit(p.last)}, ${lit(p.username)}, ${lit(p.ig)}, 'New Haven SoccerRoof', '06511', 60)`)}
      on conflict (id) do update set approved = true, first_name = excluded.first_name, last_name = excluded.last_name, username = excluded.username, instagram = excluded.instagram, nearest_venue = excluded.nearest_venue, zip_code = excluded.zip_code, max_drive_minutes = excluded.max_drive_minutes;
    insert into public.player_ratings (user_id, score, sessions, reliability) values ${rows((p) => `('${p.id}', ${p.score}, 12, 90)`)}
      on conflict (user_id) do update set score = excluded.score, sessions = 12, reliability = 90;
    -- one earlier rated game each, so every player has a settled-enough exact rating, like real members (a player with no rated game counts as unrated)
    insert into public.tier_sessions (id, organizer_id, venue, starts_at, capacity) values ('00000000-0000-4000-8000-0000000000aa', '${ADMIN}', 'Earlier game', now() - interval '30 days', 20) on conflict (id) do nothing;
    insert into public.rating_events (session_id, user_id, votes_received, votes_expected, peer_weight, k_factor, delta, score_before, score_after) values
      ${rows((p) => `('00000000-0000-4000-8000-0000000000aa', '${p.id}', 3, 3, 1, 1, 0, ${p.score}, ${p.score})`)};
    insert into public.user_waiver_acceptance (user_id, version) values ${rows((p) => `('${p.id}', 'v1.6')`)};
    insert into public.user_push_devices (user_id, expo_push_token, installation_context, push_notifications_enabled) values
      ${rows((p) => `('${p.id}', 'ExponentPushToken[u${p.id.replace(/-/g, "")}]', 'standalone', true)`)};
  `);
}

export function seedAdmin(): void {
  psql(`
    insert into auth.users (id) values ('${ADMIN}') on conflict do nothing;
    insert into public.profiles (id, approved, is_admin, first_name, last_name, username, nearest_venue) values ('${ADMIN}', true, true, 'Olivia', 'Organizer', 'organizer', 'New Haven SoccerRoof')
      on conflict (id) do update set is_admin = true, approved = true;
    insert into public.user_push_devices (user_id, expo_push_token, installation_context, push_notifications_enabled) values ('${ADMIN}', 'ExponentPushToken[u${ADMIN.replace(/-/g, "")}]', 'standalone', true);
  `);
}

export type Call = { status: number; json: any; ms: number };
export type StepStat = { step: string; ms: number; requests: number };
export const steps: StepStat[] = [];
/** Admin requests per phase (taps). */
export const adminRequests: Record<string, number> = {};
/** Anything the released mobile app would find unusable (empty lists, null fields it does not expect). */
export const mobileFindings: string[] = [];

let phase = "setup";
export const setPhase = (p: string) => {
  phase = p;
};

type Handler = (req: Request) => Promise<Response>;

/** Calls a real route handler with a real Request. Counts admin requests per phase and records the time. */
export async function call(handler: Handler, method: "GET" | "POST", path: string, opts: { as?: string | null; body?: unknown; admin?: boolean } = {}): Promise<Call> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.as) headers.authorization = `Bearer ${token(opts.as)}`;
  const req = new Request(`http://rehearsal.test${path}`, { method, headers, body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined });
  const t0 = performance.now();
  const n0 = requestLog.length;
  const res = await handler(req);
  const text = await res.text();
  const ms = performance.now() - t0;
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { _raw: text };
  }
  steps.push({ step: `${phase}: ${method} ${path.split("?")[0]}`, ms, requests: requestLog.length - n0 });
  if (opts.admin) adminRequests[phase] = (adminRequests[phase] ?? 0) + (method === "POST" ? 1 : 0);
  return { status: res.status, json, ms };
}

export function pushesTo(userId: string, since = 0): Push[] {
  return pushes.slice(since).filter((p) => p.userId === userId);
}

/** Eastern wall clock "YYYY-MM-DDTHH:mm" some days from now. */
export function easternIn(days: number, hhmm: string): string {
  const d = new Date(Date.now() + days * 86400000);
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
  return `${day}T${hhmm}`;
}

/** Leak scan for any response a non-admin can read. Returns the reasons it found (empty means clean). */
export function leaks(label: string, json: unknown, secrets: { handles: string[]; instructions: string[]; fullNames?: string[] }, opts: { allowPaymentMode?: boolean } = {}): string[] {
  const out: string[] = [];
  const text = JSON.stringify(json ?? null);
  const badKey = /^(instagram|captain_instagram|payment_instructions|payment_method|payment_status|payment_due_at|payment_received_at|players_paid|stripe.*|zelle|paypal|pot|draw_avg|tiebreak_draw|email|phone|score_exact|rating|ratings|exact_rating|reliability|sessions|user_agent|ip)$/i;
  const walk = (v: unknown, path: string) => {
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`));
    else if (v && typeof v === "object") {
      for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
        if (badKey.test(k) && !(opts.allowPaymentMode && k === "payment_mode")) out.push(`${label}: forbidden field "${k}" at ${path}`);
        walk(x, `${path}.${k}`);
      }
    }
  };
  walk(json, "$");
  for (const h of secrets.handles) if (text.includes(h)) out.push(`${label}: an Instagram handle (${h}) is in the response`);
  for (const s of secrets.instructions) if (s && text.includes(s)) out.push(`${label}: payment instructions text is in the response`);
  for (const n of secrets.fullNames ?? []) if (text.includes(n)) out.push(`${label}: a full name (${n}) is in the response`);
  return out;
}

// ---------- independent calculation of group standings ----------
export type GM = { a: string; b: string; sa: number; sb: number };
export type Row = { team: string; p: number; w: number; d: number; l: number; gf: number; ga: number; gd: number; pts: number };

export function table(teams: string[], ms: GM[]): Map<string, Row> {
  const t = new Map<string, Row>(teams.map((id) => [id, { team: id, p: 0, w: 0, d: 0, l: 0, gf: 0, ga: 0, gd: 0, pts: 0 }]));
  for (const m of ms) {
    const A = t.get(m.a), B = t.get(m.b);
    if (!A || !B) continue;
    A.p++; B.p++; A.gf += m.sa; A.ga += m.sb; B.gf += m.sb; B.ga += m.sa;
    if (m.sa > m.sb) { A.w++; B.l++; A.pts += 3; } else if (m.sa < m.sb) { B.w++; A.l++; B.pts += 3; } else { A.d++; B.d++; A.pts++; B.pts++; }
  }
  for (const r of t.values()) r.gd = r.gf - r.ga;
  return t;
}

/** Points, goal difference, goals scored, head-to-head among the tied teams, then the stored draw value. */
export function rankIndependent(teams: string[], ms: GM[], draw: Map<string, number>): string[] {
  const t = table(teams, ms);
  const key = (id: string) => t.get(id)!;
  const sorted = [...teams].sort((x, y) => key(y).pts - key(x).pts || key(y).gd - key(x).gd || key(y).gf - key(x).gf);
  const out: string[] = [];
  let i = 0;
  while (i < sorted.length) {
    let j = i + 1;
    while (j < sorted.length && key(sorted[j]!).pts === key(sorted[i]!).pts && key(sorted[j]!).gd === key(sorted[i]!).gd && key(sorted[j]!).gf === key(sorted[i]!).gf) j++;
    const tied = sorted.slice(i, j);
    if (tied.length > 1) {
      const mini = table(tied, ms.filter((m) => tied.includes(m.a) && tied.includes(m.b)));
      tied.sort((x, y) => mini.get(y)!.pts - mini.get(x)!.pts || mini.get(y)!.gd - mini.get(x)!.gd || mini.get(y)!.gf - mini.get(x)!.gf || (draw.get(y) ?? 0) - (draw.get(x) ?? 0));
    }
    out.push(...tied);
    i = j;
  }
  return out;
}

/** Deterministic mix of results: wins, draws and big margins. */
export function scoreFor(rand: () => number): [number, number] {
  const r = rand();
  if (r < 0.2) { const g = Math.floor(rand() * 3); return [g, g]; }
  if (r < 0.35) return rand() < 0.5 ? [8 + Math.floor(rand() * 5), Math.floor(rand() * 2)] : [Math.floor(rand() * 2), 8 + Math.floor(rand() * 5)];
  const a = Math.floor(rand() * 5), b = Math.floor(rand() * 5);
  return [a, b];
}

export function report(): { maxStep: StepStat | null; slowest: StepStat[]; adminRequests: Record<string, number> } {
  const slowest = [...steps].sort((a, b) => b.ms - a.ms).slice(0, 5);
  return { maxStep: slowest[0] ?? null, slowest, adminRequests };
}
