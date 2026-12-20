#!/usr/bin/env node
/**
 * Builds scripts/tournament-schema/tournament_schema_drift.sql from the CODE (not from the migrations): every tournament table the server and
 * the mobile app call through Supabase, and every column those calls name. The result is a read only SQL query that returns ONLY what is
 * missing from the live database, one row per missing table, column, relationship or function. An empty result means no drift.
 *
 *   node scripts/tournament-schema/generate-drift-query.mjs          writes the file
 *   node scripts/tournament-schema/generate-drift-query.mjs --check  fails if the committed file is out of date (the tests run this)
 *
 * How columns are found: for each `.from("<table>")` call, the rest of that call chain is read for select("a, b"), insert / update / upsert({...})
 * keys, eq / neq / in / is / not / gt / gte / lt / lte / ilike / order("col"), and onConflict: "a,b". Embedded tables in a select
 * (`tournaments(id, title)`) become a relationship check plus their own columns. A `select: "..."` next to `supabaseTable: "<table>"` in the
 * admin export table is read the same way. Tables only reached through database functions (called with rpc) are listed by name in EXTRA below.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OUT = join(ROOT, "scripts/tournament-schema/tournament_schema_drift.sql");
const SCAN = ["app", "lib", "shared", "mobile"];
const SKIP_DIR = new Set(["node_modules", ".next", "__tests__", ".expo", "dist", "build", "assets"]);

/** Tables that count as "tournament tables" (the code reaches them with .from). */
const isTournamentTable = (t) => /^tournaments?$/.test(t) || /^tournament_/.test(t) || /^tourney_/.test(t);
/** Not tournament tables: the separate esports registration product. */
const NOT_OURS = new Set(["tournament_registrations"]);

/** Reached only through database functions (rpc), so no .from call names them. Table existence only. Each says which function uses it. */
const EXTRA_TABLES = [
  ["tournament_rating_days", "database function tournament_day_session (called by tournament_sync_match)"],
  ["tournament_match_rating", "database function apply_result_rating (called by tournament_sync_match)"],
];
/**
 * Columns the code writes through a variable or a mapped list, which the call-chain reading cannot see. Generate Groups writes the draw
 * seed, pot and average (it retries without them when the columns are missing, so a drift row here is a warning, not an outage).
 */
const EXTRA_COLUMNS = [
  ["tournament_group_members", "seed", "app/api/admin/tournaments/bracket/route.ts"],
  ["tournament_group_members", "pot", "app/api/admin/tournaments/bracket/route.ts"],
  ["tournament_group_members", "draw_avg", "app/api/admin/tournaments/bracket/route.ts"],
  // The group schedule import saves the field (and retries without it when the column is missing).
  ["tournament_matches", "field_number", "lib/tournament/importGroupSchedule.ts"],
];
/** Database functions the tournament code calls with rpc. */
const RPC_FUNCTIONS = ["tournament_forget_matches", "tournament_sync_match", "tournament_sync_tournament"];
/** The team chat rooms the tournament code creates (lib/chat/tournamentTeamRoom.ts): columns it writes. */
const CHAT_FILES = new Set(["lib/chat/tournamentTeamRoom.ts"]);
const CHAT_TABLES = new Set(["chat_rooms", "chat_room_members"]);

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (SKIP_DIR.has(name)) continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const addCol = (map, table, col, file) => {
  if (!IDENT.test(col) || col === "") return;
  const key = `${table}\u0000${col}`;
  if (!map.has(key)) map.set(key, file);
};

/** Splits "a, b, rel(c, d), e:f" at top level commas. */
function splitTop(s) {
  const parts = [];
  let depth = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") depth++;
    if (ch === ")") depth--;
    if (ch === "," && depth === 0) {
      parts.push(cur);
      cur = "";
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((x) => x.trim()).filter(Boolean);
}

function readSelect(table, text, file, cols, rels) {
  const clean = text.replace(/\$\{[^}]*\}/g, "").replace(/\s+/g, " ");
  for (let part of splitTop(clean)) {
    if (part === "*") continue;
    const embed = /^(?:[a-z_]+:)?([a-z_]+)(?:!inner|!left)?\(([^]*)\)$/i.exec(part);
    if (embed) {
      const rel = embed[1];
      rels.set(`${table}\u0000${rel}`, file);
      readSelect(rel, embed[2], file, cols, rels);
      continue;
    }
    part = part.replace(/^[a-z_]+:/i, "").replace(/::.*$/, "").trim();
    addCol(cols, table, part, file);
  }
}

/** Keys of the first object literal in `text` (depth one only). */
function objectKeys(text) {
  const start = text.indexOf("{");
  if (start < 0) return [];
  let depth = 0;
  let i = start;
  let cur = "";
  const keys = [];
  const flush = () => {
    const seg = cur.trim();
    cur = "";
    if (!seg) return;
    const m = /^(?:"([a-z_][a-z0-9_]*)"|'([a-z_][a-z0-9_]*)'|([A-Za-z_][A-Za-z0-9_]*))\s*(?::|$)/.exec(seg);
    if (m) keys.push(m[1] ?? m[2] ?? m[3]);
  };
  for (; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
      if (depth === 1) continue;
    } else if (ch === "}" || ch === ")" || ch === "]") {
      depth--;
      if (depth === 0) {
        flush();
        break;
      }
    } else if (ch === "," && depth === 1) {
      flush();
      continue;
    }
    if (depth >= 1) cur += ch;
  }
  return keys.filter((k) => IDENT.test(k));
}

function scanFile(file, rel, tables, cols, rels, usedTables) {
  const src = readFileSync(file, "utf8");
  const wanted = (t) => (isTournamentTable(t) && !NOT_OURS.has(t)) || (CHAT_FILES.has(rel) && CHAT_TABLES.has(t));

  // .from("table") call chains
  const fromRe = /\.from\(\s*["']([a-z_]+)["']\s*\)/g;
  let m;
  while ((m = fromRe.exec(src))) {
    const table = m[1];
    if (!wanted(table)) continue;
    usedTables.set(table, usedTables.get(table) ?? rel);
    // the chain: up to the next ".from(" or a statement end, at most 1800 characters
    let end = Math.min(src.length, m.index + 1800);
    const nextFrom = src.indexOf(".from(", m.index + m[0].length);
    if (nextFrom > 0 && nextFrom < end) end = nextFrom;
    const stop = src.slice(m.index + m[0].length, end).search(/;\s*(\n|$)/);
    if (stop >= 0) end = Math.min(end, m.index + m[0].length + stop);
    const chain = src.slice(m.index + m[0].length, end);

    for (const c of chain.matchAll(/\.select\(\s*(["'`])([^]*?)\1/g)) readSelect(table, c[2], rel, cols, rels);
    for (const c of chain.matchAll(/\.(eq|neq|in|is|not|gt|gte|lt|lte|ilike|like|order|contains)\(\s*["']([a-z_][a-z0-9_]*)["']/g)) addCol(cols, table, c[2], rel);
    for (const c of chain.matchAll(/\.(insert|update|upsert)\(/g)) {
      for (const k of objectKeys(chain.slice(c.index + c[0].length - 0))) addCol(cols, table, k, rel);
      // an array of rows: .insert([{...}, ...]) / .insert(rows.map((r) => ({...})))
      const after = chain.slice(c.index + c[0].length);
      const lit = after.indexOf("{");
      if (lit >= 0 && lit < 120) for (const k of objectKeys(after.slice(lit))) addCol(cols, table, k, rel);
    }
    for (const c of chain.matchAll(/onConflict:\s*["']([a-z_,\s]+)["']/g)) for (const k of c[1].split(",")) addCol(cols, table, k.trim(), rel);
  }

  // admin export table: supabaseTable: "x", select: "..."
  for (const c of src.matchAll(/supabaseTable:\s*["']([a-z_]+)["'][^]*?select:\s*(?:\n\s*)?["']([^"']+)["']/g)) {
    if (!wanted(c[1])) continue;
    usedTables.set(c[1], usedTables.get(c[1]) ?? rel);
    readSelect(c[1], c[2], rel, cols, rels);
  }
  // rpc functions
  for (const c of src.matchAll(/\.rpc\(\s*["']([a-z_]+)["']/g)) {
    if (/^tournament_/.test(c[1]) && !RPC_FUNCTIONS.includes(c[1])) RPC_FUNCTIONS.push(c[1]);
  }
}

export function build() {
  const cols = new Map();
  const rels = new Map();
  const usedTables = new Map();
  const files = SCAN.flatMap((d) => walk(join(ROOT, d)));
  for (const f of files.sort()) scanFile(f, relative(ROOT, f).split("\\").join("/"), null, cols, rels, usedTables);

  for (const [t, c, f] of EXTRA_COLUMNS) addCol(cols, t, c, f);
  const tableRows = new Map(usedTables);
  for (const [t, why] of EXTRA_TABLES) if (!tableRows.has(t)) tableRows.set(t, why);

  const colRows = [...cols.entries()]
    .map(([k, f]) => [...k.split("\u0000"), f])
    .filter(([t]) => tableRows.has(t) || CHAT_TABLES.has(t))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const relRows = [...rels.entries()]
    .map(([k, f]) => [...k.split("\u0000"), f])
    .filter(([a, b]) => tableRows.has(a) && tableRows.has(b))
    .sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const tbls = [...tableRows.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const fns = [...new Set(RPC_FUNCTIONS)].sort();

  const q = (s) => `'${String(s).replace(/'/g, "''")}'`;
  const lines = [];
  lines.push("-- Tournament schema drift. READ ONLY. Returns ONLY what is missing; an empty result means no drift.");
  lines.push("-- Generated from the code by scripts/tournament-schema/generate-drift-query.mjs (do not edit by hand; the tests check it is current).");
  lines.push(`-- Checks ${tbls.length} tables, ${colRows.length} columns, ${relRows.length} table relationships and ${fns.length} functions that the server and the app code use.`);
  lines.push("-- Run it in the Supabase SQL editor. Columns: problem, tbl, col, used_by (a file that uses it).");
  lines.push("with need_tables(tbl, used_by) as (values");
  lines.push(tbls.map(([t, f]) => `  (${q(t)}, ${q(f)})`).join(",\n"));
  lines.push("),");
  lines.push("need_cols(tbl, col, used_by) as (values");
  lines.push(colRows.map(([t, c, f]) => `  (${q(t)}, ${q(c)}, ${q(f)})`).join(",\n"));
  lines.push("),");
  lines.push("need_rels(tbl, related, used_by) as (values");
  lines.push(relRows.length ? relRows.map(([a, b, f]) => `  (${q(a)}, ${q(b)}, ${q(f)})`).join(",\n") : "  ('', '', '')");
  lines.push("),");
  lines.push("need_fns(fn) as (values");
  lines.push(fns.map((f) => `  (${q(f)})`).join(",\n"));
  lines.push("),");
  lines.push("missing_tables as (");
  lines.push("  select t.tbl, t.used_by from need_tables t where to_regclass('public.' || quote_ident(t.tbl)) is null");
  lines.push(")");
  lines.push("select 'missing table' as problem, m.tbl, null::text as col, m.used_by from missing_tables m");
  lines.push("union all");
  lines.push("select 'missing column', c.tbl, c.col, c.used_by");
  lines.push("  from need_cols c");
  lines.push(" where c.tbl not in (select tbl from missing_tables)");
  lines.push("   and to_regclass('public.' || quote_ident(c.tbl)) is not null");
  lines.push("   and not exists (select 1 from information_schema.columns k where k.table_schema = 'public' and k.table_name = c.tbl and k.column_name = c.col)");
  lines.push("union all");
  lines.push("select 'missing relationship (foreign key)', r.tbl, r.related, r.used_by");
  lines.push("  from need_rels r");
  lines.push(" where r.tbl <> '' and to_regclass('public.' || quote_ident(r.tbl)) is not null and to_regclass('public.' || quote_ident(r.related)) is not null");
  lines.push("   and not exists (");
  lines.push("     select 1 from pg_constraint fk");
  lines.push("      where fk.contype = 'f'");
  lines.push("        and ((fk.conrelid = to_regclass('public.' || quote_ident(r.tbl)) and fk.confrelid = to_regclass('public.' || quote_ident(r.related)))");
  lines.push("          or (fk.conrelid = to_regclass('public.' || quote_ident(r.related)) and fk.confrelid = to_regclass('public.' || quote_ident(r.tbl)))))");
  lines.push("union all");
  lines.push("select 'missing function', f.fn, null::text, 'called with rpc'");
  lines.push("  from need_fns f");
  lines.push(" where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = f.fn)");
  lines.push("order by 1, 2, 3;");
  lines.push("");
  return lines.join("\n");
}

if (process.argv[1] && process.argv[1].endsWith("generate-drift-query.mjs")) {
  const text = build();
  if (process.argv.includes("--check")) {
    let current = "";
    try {
      current = readFileSync(OUT, "utf8");
    } catch {
      /* missing */
    }
    if (current !== text) {
      console.error("tournament_schema_drift.sql is out of date. Run: node scripts/tournament-schema/generate-drift-query.mjs");
      process.exit(1);
    }
    console.log("tournament_schema_drift.sql is current.");
  } else {
    writeFileSync(OUT, text);
    console.log(`Wrote ${relative(ROOT, OUT)}`);
  }
}
