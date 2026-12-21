import { spawnSync } from "node:child_process";
import type { SupabaseClient } from "@supabase/supabase-js";

import { TEST_DB } from "./harness";

/**
 * A small Supabase-shaped client that talks to the scratch Postgres through psql, so the REAL server code (lib/tournament/manualPayment.ts and
 * friends) runs against the real tables and the real CHECK constraints instead of an in-memory fake. It supports the calls those code paths
 * make: from().select/insert/update with eq, neq, in, is, order, limit, single, maybeSingle. Each statement is its own committed psql call, so a
 * test cleans up after itself. Errors come back as { message } with Postgres's own wording. Scratch databases only (the harness refuses production).
 */

type Err = { message: string; code?: string } | null;
type Row = Record<string, unknown>;

const lit = (v: unknown): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "boolean") return v ? "true" : "false";
  if (typeof v === "number") return String(v);
  if (typeof v === "object") return `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;
  return `'${String(v).replace(/'/g, "''")}'`;
};
const ident = (s: string) => `"${s.replace(/"/g, '""')}"`;

export function psqlExec(sql: string): { out: string; err: string; ok: boolean } {
  const r = spawnSync("psql", [TEST_DB, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-c", sql], { encoding: "utf8" });
  return { out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), ok: r.status === 0 };
}

class Q implements PromiseLike<{ data: unknown; error: Err }> {
  private mode: "select" | "insert" | "update" | "delete" = "select";
  private cols = "*";
  private where: string[] = [];
  private payload: Row | Row[] | null = null;
  private lim: number | null = null;
  private off = 0;
  private ord: string | null = null;
  private one: "single" | "maybe" | null = null;
  private returning = false;
  constructor(private table: string) {}

  select(cols = "*") {
    if (this.mode === "select") this.cols = cols.split(",").map((c) => c.trim()).filter(Boolean).map((c) => (c === "*" ? "*" : ident(c))).join(", ") || "*";
    else this.returning = true;
    return this;
  }
  insert(p: Row | Row[]) { this.mode = "insert"; this.payload = p; return this; }
  update(p: Row) { this.mode = "update"; this.payload = p; return this; }
  delete() { this.mode = "delete"; return this; }
  eq(c: string, v: unknown) { this.where.push(`${ident(c)} = ${lit(v)}`); return this; }
  neq(c: string, v: unknown) { this.where.push(`${ident(c)} is distinct from ${lit(v)}`); return this; }
  in(c: string, vs: unknown[]) { this.where.push(vs.length ? `${ident(c)} in (${vs.map(lit).join(", ")})` : "false"); return this; }
  is(c: string, v: unknown) { this.where.push(v === null ? `${ident(c)} is null` : `${ident(c)} is ${lit(v)}`); return this; }
  order(c: string, o?: { ascending?: boolean }) { this.ord = `${ident(c)} ${o?.ascending === false ? "desc" : "asc"}`; return this; }
  limit(n: number) { this.lim = n; return this; }
  /** Like PostgREST: rows from a to b, both counted from 0 and both included. */
  range(a: number, b: number) { this.off = a; this.lim = b - a + 1; return this; }
  single() { this.one = "single"; return this; }
  maybeSingle() { this.one = "maybe"; return this; }

  private sql(): string {
    const w = this.where.length ? ` where ${this.where.join(" and ")}` : "";
    const t = `public.${ident(this.table)}`;
    if (this.mode === "select") {
      return `select coalesce(json_agg(q), '[]'::json) from (select ${this.cols} from ${t}${w}${this.ord ? ` order by ${this.ord}` : ""}${this.lim != null ? ` limit ${this.lim}` : ""}${this.off ? ` offset ${this.off}` : ""}) q`;
    }
    if (this.mode === "insert") {
      const rows = Array.isArray(this.payload) ? this.payload : [this.payload as Row];
      const keys = [...new Set(rows.flatMap((r) => Object.keys(r)))];
      const values = rows.map((r) => `(${keys.map((k) => lit(r[k])).join(", ")})`).join(", ");
      return `with i as (insert into ${t} (${keys.map(ident).join(", ")}) values ${values} returning *) select coalesce(json_agg(i), '[]'::json) from i`;
    }
    if (this.mode === "update") {
      const set = Object.entries(this.payload as Row).map(([k, v]) => `${ident(k)} = ${lit(v)}`).join(", ");
      return `with u as (update ${t} set ${set}${w} returning *) select coalesce(json_agg(u), '[]'::json) from u`;
    }
    return `with d as (delete from ${t}${w} returning *) select coalesce(json_agg(d), '[]'::json) from d`;
  }

  private run(): { data: unknown; error: Err } {
    const r = psqlExec(this.sql());
    if (!r.ok) {
      const m = /ERROR:\s+(.*)/.exec(r.err);
      return { data: null, error: { message: m ? m[1]!.trim() : r.err } };
    }
    let rows: Row[] = [];
    try {
      rows = JSON.parse(r.out || "[]") as Row[];
    } catch {
      rows = [];
    }
    const showRows = this.mode === "select" || this.returning;
    if (!showRows) return { data: null, error: null };
    if (this.one === "single") return rows.length === 1 ? { data: rows[0], error: null } : { data: null, error: { message: "single row expected" } };
    if (this.one === "maybe") return { data: rows[0] ?? null, error: null };
    return { data: rows, error: null };
  }

  then<R1 = { data: unknown; error: Err }, R2 = never>(onf?: ((v: { data: unknown; error: Err }) => R1 | PromiseLike<R1>) | null, onr?: ((e: unknown) => R2 | PromiseLike<R2>) | null) {
    return Promise.resolve().then(() => this.run()).then(onf, onr);
  }
}

export function pgClient(): SupabaseClient {
  return { from: (table: string) => new Q(table) } as unknown as SupabaseClient;
}

/** Runs a whole script (several statements, its own begin and commit) as given. Committed. */
export function psqlScript(sql: string): { out: string; err: string; ok: boolean } {
  const r = spawnSync("psql", [TEST_DB, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", "-"], { input: sql, encoding: "utf8" });
  return { out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim(), ok: r.status === 0 };
}
