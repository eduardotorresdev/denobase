import type { DatabaseSync } from "node:sqlite";
import type { CollectionConfig, IndexConfig } from "../core/types.ts";
import { openDb } from "../core/db.ts";
import { collectionToTable, createIndexSql, indexName, isMany, quoteIdent } from "../schema/mod.ts";
import { selectRows } from "../sql/read.ts";
import type { SlowQueryGroup } from "./store.ts";

/**
 * Why a recorded slow statement is slow, in plain words, and the index that would fix it. The plan comes from SQLite
 * (EXPLAIN QUERY PLAN, which runs nothing); a suggestion is only made after an empty copy of the schema with that
 * index showed the planner using it, so a guess that would not help is never shown. Nothing is created here.
 */

export type SlowReasonCode = "full_scan" | "sort" | "text_search" | "join_scan" | "index_scan";

export interface SlowReason {
  code: SlowReasonCode;
  text: string;
}

export interface IndexSuggestion {
  collection: string;
  /** The entry for the collection's `indexes`; null when `indexes` cannot declare it (see `sql`). */
  text: string | null;
  sql: string;
}

export interface SlowQuery extends SlowQueryGroup {
  /** SQLite's own lines; empty when the statement could not be explained (see `note`). */
  plan: string[];
  reasons: SlowReason[];
  suggestion: IndexSuggestion | null;
  /** Why something is missing: not a read, cut text, a constant that is not known. */
  note: string;
}

const ID = `(?:"(?:[^"]|"")+"|[A-Za-z_]\\w*)`;
const COL = `(?:${ID}\\.)?${ID}`;
const EXPR = `COALESCE\\(\\s*${COL}\\s*,\\s*(?:0|'[^']*')\\s*\\)|${COL}`;
const COALESCE_UNKNOWN = new RegExp(`COALESCE\\(\\s*(${COL})\\s*,\\s*\\?\\s*\\)`, "gi");
const SOURCE = new RegExp(`\\b(?:FROM|JOIN)\\s+(${ID})(?!\\w|\\s*\\()(?:\\s+(?:AS\\s+)?(${ID}))?`, "gi");
const COMPARE = new RegExp(`^(${EXPR})\\s*(<=|>=|=|<|>|\\bIN\\b)\\s*(?:\\?|\\(\\?\\)|[:$@]\\w+)$`, "i");
const IS_NULL = new RegExp(`^(${COL})\\s+IS\\s+NULL$`, "i");
const ORDER_TERM = new RegExp(`^(${EXPR})(?:\\s+(ASC|DESC))?$`, "i");
const NOT_ALIAS = /^(LEFT|RIGHT|FULL|INNER|CROSS|NATURAL|JOIN|ON|USING|WHERE|GROUP|HAVING|WINDOW|ORDER|LIMIT|UNION)$/i;

const unquote = (id: string) => id[0] === '"' ? id.slice(1, -1).replaceAll('""', '"') : id;

/** "orders"."total" as its alias (none when bare) and column. */
function column(ref: string): { alias?: string; name: string } {
  const [a, b] = ref.match(new RegExp(ID, "g"))!.map(unquote);
  return b === undefined ? { name: a } : { alias: a, name: b };
}

/** Which table each alias of the statement names; an alias used for two tables names neither. */
function sources(sql: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const [, t, a] of sql.matchAll(SOURCE)) {
    const table = unquote(t);
    const alias = a && !NOT_ALIAS.test(a) ? unquote(a) : table;
    out.set(alias, out.has(alias) && out.get(alias) !== table ? "" : table);
  }
  return out;
}

/**
 * The stored text has every literal replaced by `?`, and an index on an expression only serves the exact expression.
 * The one the record layer writes is `COALESCE(col, <zero of the field's type>)` (pbfilter fieldColumn, whereToSql),
 * so the field gives the constant back. A json field has no single zero: its `?` stays.
 */
export function restoreConstants(sql: string, collections: CollectionConfig[]): string {
  const from = sources(sql);
  return sql.replace(COALESCE_UNKNOWN, (whole, ref: string) => {
    const { alias, name } = column(ref);
    const table = alias === undefined ? (from.size === 1 ? [...from.values()][0] : undefined) : from.get(alias);
    const c = collections.find((x) => x.slug === table);
    const zero = c && zeroOf(c, name);
    return zero === undefined ? whole : `COALESCE(${ref}, ${zero})`;
  });
}

function zeroOf(c: CollectionConfig, name: string): string | undefined {
  const f = c.fields.find((x) => x.name === name);
  if (f?.type === "json") return undefined;
  if (f && isMany(f)) return "'[]'";
  const col = collectionToTable(c).columns.find((x) => x.name === name);
  return col && (col.sqlType === "TEXT" ? "''" : "0");
}

/** Calls at(i) for every position outside parentheses and quotes. */
function atTop(sql: string, at: (i: number) => void): void {
  let depth = 0, quote = "";
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0) at(i);
  }
}

function splitTop(sql: string, separator: "AND" | "OR" | ","): string[] {
  const re = separator === "," ? /,/y : new RegExp(`(?<!\\w)${separator}\\b`, "iy");
  const out: string[] = [];
  let from = 0;
  atTop(sql, (i) => {
    re.lastIndex = i;
    if (i < from || !re.test(sql)) return;
    out.push(sql.slice(from, i).trim());
    from = re.lastIndex;
  });
  return [...out, sql.slice(from).trim()];
}

/** The expression without the parentheses that wrap all of it. */
function unwrap(sql: string): string {
  for (let s = sql.trim();; s = s.slice(1, -1).trim()) {
    if (s[0] !== "(" || s.at(-1) !== ")") return s;
    // Something at the top level means the first and the last parenthesis are not one pair: (a) AND (b).
    let outside = false;
    atTop(s, () => outside = true);
    if (outside || splitsInside(s)) return s;
  }
}

/** (a)(b): nothing at the top level, yet not one pair. */
function splitsInside(s: string): boolean {
  let depth = 0;
  for (let i = 0; i < s.length - 1; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return true;
  }
  return false;
}

const CLAUSE = /(?<![\w."])(WITH|FROM|WHERE|GROUP BY|HAVING|WINDOW|ORDER BY|LIMIT|UNION|INTERSECT|EXCEPT)\b/iy;

interface Clauses {
  where: string;
  order: string;
}

/** WHERE and ORDER BY of a plain SELECT; null for a WITH or a compound one, where a clause's owner is not evident. */
function clauses(sql: string): Clauses | null {
  const marks: { kw: string; from: number; body: number }[] = [];
  atTop(sql, (i) => {
    CLAUSE.lastIndex = i;
    const m = CLAUSE.exec(sql);
    if (m) marks.push({ kw: m[1].toUpperCase(), from: i, body: CLAUSE.lastIndex });
  });
  if (marks.some((m) => /WITH|UNION|INTERSECT|EXCEPT/.test(m.kw))) return null;
  const body = (kw: string) => {
    const i = marks.findIndex((m) => m.kw === kw);
    return i < 0 ? "" : sql.slice(marks[i].body, marks[i + 1]?.from).trim();
  };
  return { where: body("WHERE"), order: body("ORDER BY") };
}

/** Something an index can hold: a column, or the exact expression over one. */
interface Key {
  alias?: string;
  column: string;
  /** As CREATE INDEX writes it: no table name. */
  sql: string;
  plain: boolean;
  desc?: boolean;
}

function key(expr: string): Key {
  const inner = expr.match(new RegExp(`^COALESCE\\(\\s*(${COL})\\s*,\\s*(.+?)\\s*\\)$`, "i"));
  const { alias, name } = column(inner ? inner[1] : expr);
  const col = quoteIdent(name);
  return { alias, column: name, sql: inner ? `COALESCE(${col}, ${inner[2]})` : col, plain: !inner };
}

/** The conditions of a WHERE an index can serve, all of which must hold. */
function conditions(where: string): { equal: Key[]; range: Key[] } {
  const out = { equal: [] as Key[], range: [] as Key[] };
  const visit = (sql: string) => {
    const s = unwrap(sql);
    const ands = splitTop(s, "AND");
    if (ands.length > 1) return ands.forEach(visit);
    // (col < ? OR col IS NULL): how a comparison the zero value passes is written; both halves use the index.
    const ors = splitTop(s, "OR").map(unwrap);
    const m = ors[0].match(COMPARE);
    if (!m || ors.length > 2) return;
    const k = key(m[1]);
    if (ors.length === 2) {
      const n = ors[1].match(IS_NULL);
      if (!n || key(n[1]).column !== k.column || key(n[1]).alias !== k.alias) return;
    }
    (ors.length === 1 && /^(=|IN)$/i.test(m[2]) ? out.equal : out.range).push(k);
  };
  if (where) visit(where);
  return out;
}

/** The ORDER BY as index keys, or null when a term is not one (RANDOM(), a joined column's CASE). */
function ordering(order: string): Key[] | null {
  if (!order) return [];
  const out: Key[] = [];
  for (const term of splitTop(order, ",")) {
    const m = term.match(ORDER_TERM);
    if (!m) return null;
    out.push({ ...key(m[1]), desc: m[2]?.toUpperCase() === "DESC" });
  }
  return out;
}

const explain = (db: DatabaseSync, sql: string): string[] =>
  // selectRows refuses at compile time anything but one read, which EXPLAIN of an UPDATE would otherwise pass.
  selectRows<{ detail: string }>(db, `EXPLAIN QUERY PLAN ${sql}`).map((r) => r.detail);

const SORTS = /^USE TEMP B-TREE FOR .*ORDER BY/;
/** A pass over a table or a whole index: its alias and the index, if any. json_each and the like are not tables. */
function scanOf(line: string): { alias: string; index?: string } | null {
  if (!line.startsWith("SCAN ") || line.includes("VIRTUAL TABLE") || line.startsWith("SCAN CONSTANT")) return null;
  const m = line.match(/^SCAN (.+?)(?: EXISTS)?(?: USING (?:COVERING )?INDEX (\S+))?(?: LEFT-JOIN)?$/);
  return m && !m[1].startsWith("(") ? { alias: m[1], index: m[2] } : null;
}

function reasonsOf(plan: string[], sql: string, from: Map<string, string>, parts: Clauses | null): SlowReason[] {
  const out: SlowReason[] = [];
  const add = (code: SlowReasonCode, text: string) => {
    if (!out.some((r) => r.text === text)) out.push({ code, text });
  };
  const sorts = plan.some((l) => SORTS.test(l));
  const where = parts?.where ?? "";
  const { equal, range } = conditions(where);
  for (const line of plan) {
    const auto = line.match(/^SEARCH (\S+) USING AUTOMATIC/);
    if (auto) {
      const table = from.get(auto[1]) || auto[1];
      add("join_scan", `Reads all of ${table} to build a temporary index for the join, on every run.`);
      continue;
    }
    const scan = scanOf(line);
    if (!scan) continue;
    const table = from.get(scan.alias) || scan.alias;
    // Read through a view or inside a WITH: which condition reaches it is not evident from the text.
    const known = parts !== null && from.has(scan.alias);
    const usable = known && [...equal, ...range].some((k) => k.alias ? k.alias === scan.alias : from.size === 1);
    const others = [...from].filter(([a, t]) => t && t !== table && mentions(where, a)).map(([, t]) => t);
    if (!usable && /\bfold\(|\bLIKE\b/i.test(where || sql)) {
      add(
        "text_search",
        `Text search reads all of ${table}: an ordinary index does not help a "contains" match. A text field marked ` +
          "`searchable: true` gets one that does, for 3 letters or more.",
      );
    } else if (known && !usable && others.length) {
      add("join_scan", `Reads all of ${table} to filter it by another table (${[...new Set(others)].join(", ")}).`);
    } else if (scan.index) {
      add("index_scan", `Walks the whole index ${scan.index} of ${table}, testing each row.`);
    } else if (usable) {
      add("full_scan", `Reads all of ${table}: no index fits this filter.`);
    } else if (!known) {
      add("full_scan", `Reads all of ${table}.`);
    } else if (where) {
      add("full_scan", `Reads all of ${table}: no single index serves this kind of filter.`);
    } else if (!sorts) {
      add("full_scan", `Reads all of ${table}: nothing filters it.`);
    }
  }
  if (sorts) add("sort", "Reads and sorts every matching row before returning the first page.");
  return out;
}

const mentions = (sql: string, alias: string) =>
  [...sql.matchAll(new RegExp(COL, "g"))].some(([ref]) => column(ref).alias === alias);

/** An empty copy of db's schema with its statistics: where a candidate index is tried without touching the data. */
function emptyCopy(db: DatabaseSync): DatabaseSync {
  const copy = openDb();
  const run = (sql: string, ...params: (string | null)[]) => {
    try {
      if (params.length) copy.prepare(sql).run(...params);
      else copy.exec(sql);
    } catch { /* a shadow table its virtual table already made, a module this build lacks */ }
  };
  const objects = db.prepare(
    `SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table', 'index', 'view')
       AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 ELSE 2 END`,
  ).all() as { sql: string }[];
  for (const o of objects) run(o.sql);
  if (db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'sqlite_stat1'`).get()) {
    run("ANALYZE");
    const stats = db.prepare(`SELECT tbl, idx, stat FROM sqlite_stat1`).all() as Record<string, string | null>[];
    for (const s of stats) run(`INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES (?, ?, ?)`, s.tbl, s.idx, s.stat);
    run("ANALYZE sqlite_schema");
  }
  return copy;
}

/** The indexes worth trying for a slow pass over alias, the most complete first. */
function candidates(alias: string, only: boolean, c: CollectionConfig, parts: Clauses) {
  const columns = new Set(collectionToTable(c).columns.map((x) => x.name));
  for (const f of c.fields) if (f.type === "json" || isMany(f)) columns.delete(f.name);
  const mine = (k: Key) => (k.alias === undefined ? only : k.alias === alias) && columns.has(k.column);
  const uniq = (keys: Key[]) => keys.filter((k, i) => keys.findIndex((x) => x.sql === k.sql) === i);
  const { equal, range } = conditions(parts.where);
  const eq = uniq(equal.filter(mine)), ranges = uniq(range.filter(mine)).slice(0, 1);
  const terms = ordering(parts.order);
  const order = terms?.every(mine) ? uniq(terms) : [];
  const all = [
    ...(eq.length && order.length ? [[...eq, ...order]] : []),
    [...eq, ...ranges],
    order,
    eq,
  ].map(uniq).filter((keys) => keys.length > 0);
  return all.filter((keys, i) => all.findIndex((x) => sameKeys(x, keys)) === i);
}

const sameKeys = (a: Key[], b: Key[]) => a.length === b.length && a.every((k, i) => k.sql === b[i].sql);

/** The first index that changes the plan for the better on the empty copy, or null. */
function suggest(
  copy: DatabaseSync,
  sql: string,
  from: Map<string, string>,
  parts: Clauses,
  collections: CollectionConfig[],
): IndexSuggestion | null {
  const before = explain(copy, sql);
  const sorted = before.some((l) => SORTS.test(l));
  const scan = before.map(scanOf).find((s) => s && from.get(s.alias));
  if (!scan) return null;
  const c = collections.find((x) => x.slug === from.get(scan.alias));
  // A view has no index of its own, and a consumer cannot edit the system collections.
  if (!c || c.view || c.slug.startsWith("_")) return null;
  // The text lost its literals, so SQLite cannot tell here whether a partial index would have served it.
  const partial = copy.prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql LIKE ?`)
    .all(c.slug, "%) WHERE %") as { sql: string }[];
  let best: { suggestion: IndexSuggestion; fixed: number } | null = null;
  for (const keys of candidates(scan.alias, from.size === 1, c, parts)) {
    if (partial.some((p) => p.sql.includes(quoteIdent(keys[0].column)))) continue;
    const index = describe(copy, c.slug, keys);
    const made = tryIndex(copy, c.slug, index);
    if (!made) continue;
    const after = explain(copy, sql);
    copy.exec(`DROP INDEX ${quoteIdent(index.name!)}`);
    const uses = (l: string) => new RegExp(`INDEX ${index.name}(?= |$)`).test(l);
    const seeks = after.some((l) => l.startsWith("SEARCH ") && uses(l));
    const ordered = sorted && after.some(uses) && !after.some((l) => SORTS.test(l));
    const fixed = Number(seeks) + Number(ordered);
    if (fixed > (best?.fixed ?? 0)) best = { fixed, suggestion: { collection: c.slug, ...made } };
  }
  return best?.suggestion ?? null;
}

function describe(copy: DatabaseSync, slug: string, keys: Key[]): IndexConfig {
  const base = `idx_${slug}_${keys.map((k) => k.column).join("_")}${keys.every((k) => k.plain) ? "" : "_expr"}`;
  const taken = copy.prepare(`SELECT 1 FROM sqlite_master WHERE name = ?`);
  let name = base;
  for (let n = 2; taken.get(name); n++) name = `${base}_${n}`;
  const fields = keys.map((k) => k.plain ? k.column : k.sql);
  // One direction throughout is walked backwards by SQLite: DESC only matters when they are mixed.
  const directions = new Set(keys.filter((k) => k.desc !== undefined).map((k) => k.desc));
  const desc = directions.size > 1 ? fields.filter((_, i) => keys[i].desc) : [];
  return { name, fields, ...(desc.length ? { desc } : {}) };
}

/**
 * Creates the index on the copy the way a migration would. One `indexes` cannot declare (createIndexSql takes column
 * names, an expression fails there) is created by hand instead, and has no text to paste.
 */
function tryIndex(copy: DatabaseSync, slug: string, i: IndexConfig): { text: string | null; sql: string } | null {
  const declared = createIndexSql(slug, { name: i.name!, columns: i.fields, unique: false, desc: i.desc });
  const text = `{ ${
    [
      ...(i.name === indexName(slug, i.fields) ? [] : [`name: ${JSON.stringify(i.name)}`]),
      `fields: [${i.fields.map(literal).join(", ")}]`,
      ...(i.desc ? [`desc: [${i.desc.map(literal).join(", ")}]`] : []),
    ].join(", ")
  } }`;
  try {
    copy.exec(declared);
    return { text, sql: declared };
  } catch { /* an expression: by hand */ }
  const keys = i.fields.map((f) => (/^\w+$/.test(f) ? quoteIdent(f) : f) + (i.desc?.includes(f) ? " DESC" : ""));
  const sql = `CREATE INDEX ${quoteIdent(i.name!)} ON ${quoteIdent(slug)} (${keys.join(", ")})`;
  try {
    copy.exec(sql);
    return { text: null, sql };
  } catch {
    return null;
  }
}

/** A string as the collection's source would write it: single quotes when it holds double ones. */
const literal = (s: string) => s.includes('"') && !s.includes("'") ? `'${s}'` : JSON.stringify(s);

/** The groups with their plan, reasons and suggestion. db is the data db; it is only read. */
export function explainSlow(db: DatabaseSync, groups: SlowQueryGroup[], collections: CollectionConfig[]): SlowQuery[] {
  let copy: DatabaseSync | undefined;
  try {
    return groups.map((g) => {
      const out: SlowQuery = { ...g, plan: [], reasons: [], suggestion: null, note: "" };
      if (!/^(SELECT|WITH)\b/i.test(g.sql) || g.sql.includes(";")) {
        return { ...out, note: "Only a single read is explained." };
      }
      if (g.sql.endsWith("...")) return { ...out, note: "The statement is too long: only its start was kept." };
      // Only the record layer's statements carry a collection, and only its COALESCE has a known constant.
      const sql = g.collection ? restoreConstants(g.sql, collections) : g.sql;
      const from = sources(sql), parts = clauses(sql);
      try {
        out.plan = explain(db, sql);
      } catch {
        return { ...out, note: "SQLite could not explain it: not a read, or its tables changed since." };
      }
      out.reasons = reasonsOf(out.plan, sql, from, parts);
      if (sql.search(COALESCE_UNKNOWN) >= 0) {
        return { ...out, note: "A constant in it is not known, so the plan may differ and no index is suggested." };
      }
      if (!out.reasons.length) {
        return { ...out, note: "Its plan uses indexes: it read many rows, or the disk or the process was busy." };
      }
      if (parts) {
        try {
          out.suggestion = suggest(copy ??= emptyCopy(db), sql, from, parts, collections);
        } catch { /* the copy lacks something the statement needs: nothing is suggested */ }
      }
      return out;
    });
  } finally {
    copy?.close();
  }
}
