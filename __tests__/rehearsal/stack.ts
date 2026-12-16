import { createHmac, randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";

/**
 * The dress rehearsal stack. The REAL route handlers and library code run, unchanged, against:
 *   - a real Postgres (the "rehearsal" database from __tests__/sql/scratch-setup/rehearsal.sh, with production's two real constraints),
 *   - a real PostgREST (the same server Supabase runs) in front of it, reached by the real supabase-js client the routes already use,
 *   - one small stand-in for Supabase sign-in (/auth/v1/user), because there is no login service here: the token "t.<user id>" means that user.
 * Nothing of our own logic is replaced. Outside services are replaced at the network edge only (Expo push, which is recorded).
 *
 *   REHEARSAL_DATABASE_URL=postgresql:///rehearsal  (and the PostgREST binary, see scripts/rehearsal/fetch-postgrest.sh)
 */

export const REHEARSAL_DB = (process.env.REHEARSAL_DATABASE_URL ?? "").trim();
export const POSTGREST_BIN = process.env.POSTGREST_BIN?.trim() || path.resolve(process.cwd(), ".cache/postgrest/postgrest");
export const REHEARSAL_ENABLED = REHEARSAL_DB !== "" && existsSync(POSTGREST_BIN) && spawnSync("psql", ["--version"]).status === 0;

if (REHEARSAL_DB && /txsagoaqnohdnykweslc|supabase\.co|amazonaws/.test(REHEARSAL_DB)) throw new Error("REHEARSAL_DATABASE_URL looks like a real database. Refusing to run.");

const SECRET = "rehearsal-jwt-secret-that-is-at-least-thirty-two-chars";
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
export function jwt(role: string): string {
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ role, iss: "rehearsal", exp: Math.floor(Date.now() / 1000) + 86400 });
  return `${head}.${body}.${createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url")}`;
}

export const token = (userId: string) => `t.${userId}`;

export const uid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const lit = (v: unknown): string => (v === null || v === undefined ? "null" : typeof v === "boolean" || typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
export { lit };

/** Runs SQL against the rehearsal database (setup and independent checks only; the routes never use this). */
export function psql(sql: string): string[] {
  const r = spawnSync("psql", [REHEARSAL_DB, "-X", "-q", "-At", "-F", "|", "-v", "ON_ERROR_STOP=1", "-f", "-"], { input: sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`psql failed: ${(r.stderr ?? "").trim()}\n${sql.slice(0, 400)}`);
  return (r.stdout ?? "").split("\n").filter((l) => l !== "");
}

export type Push = { userId: string | null; token: string; title: string; body: string; data: Record<string, unknown> };
export const pushes: Push[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on("error", reject);
  });
}

let pgrst: ChildProcess | null = null;
let edge: http.Server | null = null;
let originalFetch: typeof fetch | null = null;
let started = false;
export const requestLog: { method: string; path: string; ms: number }[] = [];

export async function startStack(): Promise<void> {
  if (started) return;
  started = true;
  const restPort = await freePort();
  const edgePort = await freePort();
  const dbName = REHEARSAL_DB.replace(/^postgres(ql)?:\/\/[^/]*\//, "").replace(/\?.*$/, "");
  pgrst = spawn(POSTGREST_BIN, [], {
    env: {
      ...process.env,
      PGRST_DB_URI: `postgresql://authenticator:rehearsal@localhost:5432/${dbName}`,
      PGRST_DB_SCHEMAS: "public",
      PGRST_DB_ANON_ROLE: "anon",
      PGRST_JWT_SECRET: SECRET,
      PGRST_SERVER_HOST: "127.0.0.1",
      PGRST_SERVER_PORT: String(restPort),
      PGRST_DB_POOL: "10",
      PGRST_DB_MAX_ROWS: "100000",
      PGRST_LOG_LEVEL: "error",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let pgrstErr = "";
  pgrst.stderr?.on("data", (d) => (pgrstErr += String(d)));

  edge = http.createServer((req, res) => {
    const url = req.url ?? "/";
    if (url.startsWith("/auth/v1/user")) {
      const auth = String(req.headers.authorization ?? "");
      const m = /^Bearer t\.([0-9a-f-]{36})$/.exec(auth);
      res.setHeader("content-type", "application/json");
      if (!m) {
        res.statusCode = 401;
        res.end(JSON.stringify({ code: 401, error_code: "bad_jwt", msg: "invalid JWT" }));
        return;
      }
      res.end(JSON.stringify({ id: m[1], aud: "authenticated", role: "authenticated", email: `${m[1]}@example.test`, app_metadata: {}, user_metadata: {}, created_at: new Date().toISOString() }));
      return;
    }
    if (url.startsWith("/rest/v1/")) {
      const t0 = performance.now();
      const upstream = http.request({ host: "127.0.0.1", port: restPort, path: url.slice("/rest/v1".length), method: req.method, headers: { ...req.headers, host: `127.0.0.1:${restPort}` } }, (up) => {
        res.writeHead(up.statusCode ?? 500, up.headers);
        up.pipe(res);
        up.on("end", () => requestLog.push({ method: req.method ?? "", path: url.split("?")[0]!, ms: performance.now() - t0 }));
      });
      upstream.on("error", (e) => {
        res.statusCode = 502;
        res.end(String(e));
      });
      req.pipe(upstream);
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((r) => edge!.listen(edgePort, "127.0.0.1", () => r()));

  // wait until PostgREST answers
  const deadline = Date.now() + 20000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${restPort}/`, { headers: { authorization: `Bearer ${jwt("anon")}` } });
      if (r.status === 200) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`PostgREST did not start: ${pgrstErr.slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 150));
  }

  process.env.NEXT_PUBLIC_SUPABASE_URL = `http://127.0.0.1:${edgePort}`;
  process.env.SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
  process.env.SUPABASE_SERVICE_ROLE_KEY = jwt("service_role");
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = jwt("anon");

  // Expo push is the one outside service the tournament code reaches: record what would have been sent, answer "ok".
  originalFetch = globalThis.fetch;
  const real = originalFetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("exp.host")) {
      const msgs = JSON.parse(String(init?.body ?? "[]")) as { to: string; title: string; body: string; data?: Record<string, unknown> }[];
      for (const m of Array.isArray(msgs) ? msgs : [msgs]) {
        const mm = /ExponentPushToken\[u([0-9a-f]{32})\]/.exec(m.to);
        const id = mm ? `${mm[1]!.slice(0, 8)}-${mm[1]!.slice(8, 12)}-${mm[1]!.slice(12, 16)}-${mm[1]!.slice(16, 20)}-${mm[1]!.slice(20)}` : null;
        pushes.push({ userId: id, token: m.to, title: m.title, body: m.body, data: m.data ?? {} });
      }
      return new Response(JSON.stringify({ data: (Array.isArray(msgs) ? msgs : [msgs]).map(() => ({ status: "ok", id: randomUUID() })) }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return real(input as RequestInfo, init);
  }) as typeof fetch;
}

export async function stopStack(): Promise<void> {
  if (originalFetch) globalThis.fetch = originalFetch;
  edge?.close();
  pgrst?.kill();
  started = false;
}
