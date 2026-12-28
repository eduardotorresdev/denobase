import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CollectionConfig, Doc, Field, Where } from "../core/types.ts";
import { andWhere, type CompiledQuery, searchOf, type SortField, type SqlFragment, whereToSql } from "../query/mod.ts";
import { decoderFor, fromDb, isMany, quoteIdent, tableName, toDb } from "../schema/mod.ts";
import { perSchema, storedFields } from "../engine/fields.ts";
import { nowStamp } from "../core/time.ts";
import { type AggregateFields, type AggregateRow, AGGREGATES, orderByToSql, type Query } from "./query.ts";
import { afterRollback, prepared, txState } from "../core/db.ts";
import { collections } from "../core/registry.ts";
import { traceQuery } from "../telemetry/instrument/store.ts";
import { traced, traceSettings } from "../telemetry/instrument/child.ts";
import { currentSpan } from "../telemetry/context.ts";
import { SpanKind } from "../telemetry/span.ts";
import { normalizeSql } from "../telemetry/sql.ts";
import { readAway } from "../sql/reader.ts";

/**
 * The SQLite side of the store: Query AST in, decoded rows out. No hooks, access or validation here; the engine
 * wraps these in its pipelines. Everything SQL the record layer runs lives in this file.
 */

/** andWhere() of nothing yields {and: []}; treat it as no filter so the compiler never sees an empty group. */
function isEmpty(w?: Where): boolean {
  if (!w) return true;
  const keys = Object.keys(w);
  return keys.length === 0 || (keys.length === 1 && Array.isArray(w.and) && w.and.length === 0);
}

function fragment(db: DatabaseSync, c: CollectionConfig, where?: Where): SqlFragment {
  return isEmpty(where) ? { sql: "", params: [], joins: [] } : whereToSql(c, where!, collections, searchOf(db));
}

function table({ slug }: { slug: string }): string {
  return quoteIdent(tableName(slug));
}

type Row = Record<string, unknown>;

/** Runs sql, kept prepared, under a query span named after its verb (SELECT, INSERT, UPDATE and DELETE have 6 letters). */
function query(db: DatabaseSync, slug: string, sql: string, params: SQLInputValue[]): Row[] {
  return traceQuery(sql.slice(0, 6), slug, sql, () => prepared(db, sql).all(...params)) as Row[];
}

/** A value at once, or a promise of it when the reader thread runs the statement: awaited only then. */
export type Now<T> = T | Promise<T>;

/** query() for a page or a count, whose statement may be heavy enough for the reader thread (src/sql/reader.ts). */
function read(db: DatabaseSync, c: CollectionConfig, s: Statement): Now<Row[]> {
  const rows = readAway(db, s.sql, s.params, s.stopsAt);
  if (!rows) return query(db, c.slug, s.sql, s.params);
  const parent = currentSpan(), t0 = performance.now();
  return traced("db.query", {
    kind: SpanKind.client,
    attributes: {
      "db.system.name": "sqlite",
      "db.operation.name": "SELECT",
      "db.collection.name": c.slug,
      "db.query.reader": true,
    },
  }, async (span) => {
    if (span && traceSettings()?.recordDbText) span.setAttribute("db.query.text", normalizeSql(s.sql));
    const out = await rows;
    span?.setAttribute("db.response.returned_rows", out.length);
    parent?.increment("db.statements", 1).increment("db.statements_ms", performance.now() - t0);
    return out;
  });
}

interface Statement {
  sql: string;
  params: SQLInputValue[];
  /** The rows it reads at most, when only its LIMIT decides (no condition, nothing to join or dedupe). */
  stopsAt?: number;
}

type RowDecoder = (row: Row) => Doc;

function compileDecoder(c: CollectionConfig, decoderOf: (f: Field) => (v: unknown) => unknown): RowDecoder {
  const stored = storedFields(c);
  // A generated object literal gives every record of the collection one shape, built in a single allocation (V8
  // builds keyed stores in a loop through shape transitions, ~10x slower). Names enter the source as JSON strings.
  const k = (name: string) => JSON.stringify(name);
  const props = ["id", "created", "updated"].map((x) => `${k(x)}: row[${k(x)}]`)
    .concat(stored.map((f, i) => `${k(f.name)}: fns[${i}](row[${k(f.name)}])`));
  return new Function("fns", `return (row) => ({ ${props.join(", ")} });`)(stored.map(decoderOf));
}

const rowDecoder = perSchema((c) => compileDecoder(c, decoderFor));

/** A stored row as a record: id, created, updated, then every stored field in config order, PB zero values. */
export function decode(c: CollectionConfig, row: Row): Doc {
  return rowDecoder(c)(row);
}

/**
 * FROM/WHERE shared by find and count: the Where (access, caller) ANDed with a compiled PB filter. The filter's
 * joins go first because their ON clauses may bind params; the Where's joins never do.
 */
function body(
  db: DatabaseSync,
  c: CollectionConfig,
  where?: Where,
  pb?: CompiledQuery,
): {
  sql: string;
  params: SQLInputValue[];
  distinct: boolean;
  /** The whole table, as it is. */
  plain: boolean;
} {
  const f = fragment(db, c, where);
  const joins = [...new Set([...(pb?.joins ?? []), ...f.joins])].join(" ");
  const conds = [f.sql, pb?.where].filter(Boolean);
  const cond = conds.length === 0 ? "" : conds.length === 1 ? conds[0]! : conds.map((x) => `(${x})`).join(" AND ");
  return {
    sql: `FROM ${table(c)} ${joins}${cond ? ` WHERE ${cond}` : ""}`,
    // DISTINCT makes SQLite read and compare every matching row before LIMIT: only for a join that can repeat one (or
    // over a view, whose own rows may repeat).
    distinct: !!f.fansOut || !!pb?.fansOut || (!!c.view && joins.length > 0),
    plain: !cond && !joins && !c.view,
    params: [...(pb?.joinParams ?? []), ...f.params, ...(pb?.params ?? [])],
  };
}

function selectMany(db: DatabaseSync, c: CollectionConfig, q: Query, pb?: CompiledQuery): Statement {
  const t = table(c);
  const b = body(db, c, q.where, pb);
  const order = pb?.orderBy || orderByToSql(c, q.orderBy);
  // A whole-number LIMIT goes in the SQL text: bound as a parameter it costs SQLite ~25 us more per statement (a
  // findOne by id went from 10 to 37 us), and the distinct limits a program uses are few (1, the page sizes), so the
  // statement cache stays small. OFFSET varies with the page and stays bound.
  const literal = q.limit !== undefined && Number.isSafeInteger(q.limit);
  const page = q.limit !== undefined
    ? (literal ? ` LIMIT ${q.limit} OFFSET ?` : " LIMIT ? OFFSET ?")
    : q.offset
    ? " LIMIT -1 OFFSET ?"
    : "";
  const pageParams = q.limit !== undefined
    ? (literal ? [q.offset ?? 0] : [q.limit, q.offset ?? 0])
    : q.offset
    ? [q.offset]
    : [];
  const sql = `SELECT ${b.distinct ? "DISTINCT " : ""}${t}.* ${b.sql} ${order}${page}`;
  const stopsAt = b.plain && q.limit !== undefined ? q.limit + (q.offset ?? 0) : undefined;
  return { sql, params: [...b.params, ...pageParams], stopsAt };
}

function docs(c: CollectionConfig, rows: Row[]): Doc[] {
  const dec = rowDecoder(c);
  const out = new Array<Doc>(rows.length);
  for (let i = 0; i < rows.length; i++) out[i] = dec(rows[i]);
  return out;
}

/** The ids of up to limit rows matching the query. */
export function matchingIds(
  db: DatabaseSync,
  c: CollectionConfig,
  where: Where | undefined,
  pb: CompiledQuery | undefined,
  limit: number,
): string[] {
  const b = body(db, c, where, pb);
  const sql = `SELECT ${b.distinct ? "DISTINCT " : ""}${table(c)}."id" AS id ${b.sql} LIMIT ?`;
  return query(db, c.slug, sql, [...b.params, limit]).map((r) => String(r.id));
}

/** Rows matching the query. pb carries a compiled PB filter and/or sort (its ORDER BY replaces q.orderBy). */
export function findMany(db: DatabaseSync, c: CollectionConfig, q: Query = {}, pb?: CompiledQuery): Doc[] {
  const s = selectMany(db, c, q, pb);
  return docs(c, query(db, c.slug, s.sql, s.params));
}

/** findMany for a caller that can wait: a heavy one runs on the reader thread. */
export function readMany(db: DatabaseSync, c: CollectionConfig, q: Query = {}, pb?: CompiledQuery): Now<Doc[]> {
  const rows = read(db, c, selectMany(db, c, q, pb));
  return rows instanceof Promise ? rows.then((r) => docs(c, r)) : docs(c, rows);
}

/** PB's cap on the records one back-relation expand brings. */
const MAX_POINTING = 1000;

/** Which records of c point at each of `ids` through `field`: up to 1000 each, in row order, in one statement. */
export function idsPointingAt(
  db: DatabaseSync,
  c: CollectionConfig,
  field: Field,
  ids: readonly string[],
): Map<string, string[]> {
  const t = table(c), f = quoteIdent(field.name);
  // A single relation has its index: each id seeks its own rows and stops at the cap. A list has none to use, and a
  // view no rowid: one pass over the rows answers for every id of the page. The ids come back as one row per target.
  const many = isMany(field);
  const inOrder = c.view ? "" : " ORDER BY x.rowid";
  const sql = many || c.view
    ? `SELECT "to", json_group_array("id") AS ids FROM (SELECT ${many ? "e.value" : `x.${f}`} AS "to", x."id", ` +
      `ROW_NUMBER() OVER (PARTITION BY ${many ? "e.value" : `x.${f}`}${inOrder}) AS n ` +
      `FROM ${t} x${many ? `, json_each(COALESCE(x.${f}, '[]')) e` : ""} ` +
      `WHERE ${
        many ? "e.value" : `x.${f}`
      } IN (SELECT value FROM json_each(?))) WHERE n <= ${MAX_POINTING} GROUP BY "to"`
    : `SELECT p.value AS "to", (SELECT json_group_array("id") FROM (SELECT x."id" FROM ${t} x WHERE x.${f} = p.value` +
      `${inOrder} LIMIT ${MAX_POINTING})) AS ids FROM json_each(?) p`;
  const rows = query(db, c.slug, sql, [JSON.stringify(ids)]);
  return new Map(rows.map((r) => [String(r.to), [...new Set(JSON.parse(String(r.ids)) as string[])]]));
}

/** How many rows of c, of those where allows, point at each of `ids` through `field`: one statement, no cap. */
export function countPointingAt(
  db: DatabaseSync,
  c: CollectionConfig,
  field: Field,
  ids: readonly string[],
  where?: Where,
): Map<string, number> {
  const t = table(c), col = `${t}.${quoteIdent(field.name)}`;
  const many = isMany(field);
  const to = many ? `"__to"."value"` : col;
  const f = fragment(db, c, where);
  // A list may name the same id twice, and a join to a view (or a view itself) may repeat a row.
  const n = many || f.fansOut || !uniqueId(c) ? `COUNT(DISTINCT ${t}."id")` : "COUNT(*)";
  const from = [t, many ? `JOIN json_each(COALESCE(${col}, '[]')) "__to"` : "", ...f.joins].filter(Boolean).join(" ");
  const sql = `SELECT ${to} AS "to", ${n} AS n FROM ${from} WHERE ${to} IN (SELECT value FROM json_each(?))` +
    `${f.sql ? ` AND (${f.sql})` : ""} GROUP BY ${to}`;
  const rows = query(db, c.slug, sql, [JSON.stringify(ids), ...f.params]);
  return new Map(rows.map((r) => [String(r.to), Number(r.n)]));
}

/** Whether a view's rows cannot repeat an id: a builder view keyed by its source id, or grouped by its id column. */
export function uniqueId(c: CollectionConfig): boolean {
  const q = c.view;
  if (!q) return true;
  if (q.sql !== undefined || collections.find((x) => x.slug === q.from)?.view) return false;
  if (Object.values(q.select).some((v) => (typeof v === "string" ? v : v.path ?? "").includes("."))) return false;
  return q.groupBy?.length ? q.groupBy.length === 1 && q.groupBy[0] === q.select.id : q.select.id === "id";
}

/** The filter as a count reads it: the same rows, with SQLite free to start from a relation's side. */
function forCount(pb: CompiledQuery | undefined, where?: Where): CompiledQuery | undefined {
  if (!pb?.count) return pb;
  const { alone } = pb.count;
  return alone && isEmpty(where)
    ? { ...pb, where: alone, joins: [], joinParams: [], fansOut: false }
    : { ...pb, where: pb.count.where };
}

function selectCount(db: DatabaseSync, c: CollectionConfig, where?: Where, pb?: CompiledQuery): Statement {
  const b = body(db, c, where, forCount(pb, where));
  // A view may repeat an id (a SELECT the database cannot hold to a key): the total counts ids, as PB's
  // COUNT(DISTINCT id), while the page lists every row it selects.
  const n = b.distinct || (c.view && !uniqueId(c)) ? `COUNT(DISTINCT ${table(c)}."id")` : "COUNT(*)";
  // Counting a whole table steps through an index's pages, not its rows: always light.
  return { sql: `SELECT ${n} AS n ${b.sql}`, params: b.params, stopsAt: b.plain ? 0 : undefined };
}

export function count(db: DatabaseSync, c: CollectionConfig, where?: Where, pb?: CompiledQuery): number {
  const s = selectCount(db, c, where, pb);
  return Number(query(db, c.slug, s.sql, s.params)[0].n);
}

/** count for a caller that can wait: a heavy one runs on the reader thread. */
export function readCount(db: DatabaseSync, c: CollectionConfig, where?: Where, pb?: CompiledQuery): Now<number> {
  const rows = read(db, c, selectCount(db, c, where, pb));
  return rows instanceof Promise ? rows.then((r) => Number(r[0].n)) : Number(rows[0].n);
}

/** The rows where and pb pick, added up per group; a heavy one runs on the reader thread. orderBy names a group field, "count" or "<fn>.<field>". */
export function aggregate(
  db: DatabaseSync,
  c: CollectionConfig,
  q: { groupBy: Field[]; fields: AggregateFields; orderBy: SortField[]; limit: number },
  where?: Where,
  pb?: CompiledQuery,
): Now<AggregateRow[]> {
  const t = table(c);
  const number = (f: Field) => f.type === "number" || f.type === "checkbox";
  // A stored NULL reads as the zero value everywhere else. What never holds one keeps the bare column, and its index.
  const value = (f: Field) => {
    const col = `${t}.${quoteIdent(f.name)}`;
    const never = !c.view && (f.required || f.name === "id" || f.name === "created" || f.name === "updated");
    return never ? col : `COALESCE(${col}, ${number(f) ? "0" : "''"})`;
  };
  const cols: { name: string; sql: string }[] = [
    ...q.groupBy.map((f) => ({ name: f.name, sql: value(f) })),
    { name: "count", sql: "COUNT(*)" },
    ...AGGREGATES.flatMap((fn) =>
      q.fields[fn].map((f) => {
        const v = number(f) ? value(f) : `NULLIF(${value(f)}, '')`;
        // TOTAL adds in floating point, what the answer is anyway: SUM fails on an integer overflow.
        return { name: `${fn}.${f.name}`, sql: `${fn === "sum" ? "TOTAL" : fn.toUpperCase()}(${v})` };
      })
    ),
  ];
  // Named by position: a column's own name could be one of the table.
  const alias = new Map(cols.map((x, i) => [x.name, `"__${i}"`]));
  const b = body(db, c, where, pb);
  // A join that repeats a row would count it twice.
  const from = b.distinct ? `FROM ${t} WHERE ${t}."id" IN (SELECT ${t}."id" ${b.sql})` : b.sql;
  const group = q.groupBy.length ? ` GROUP BY ${q.groupBy.map(value).join(", ")}` : "";
  const order = q.orderBy.map((s) => `${alias.get(s.name)} ${s.direction}`).join(", ");
  const sql = `SELECT ${cols.map((x) => `${x.sql} AS ${alias.get(x.name)}`).join(", ")} ${from}${group}` +
    `${order ? ` ORDER BY ${order}` : ""} LIMIT ${q.limit}`;
  const cell = (r: Row, name: string) => r[alias.get(name)!.slice(1, -1)];
  const decoded = (r: Row): AggregateRow => {
    const out: AggregateRow = { count: Number(cell(r, "count")) };
    for (const f of q.groupBy) out[f.name] = fromDb(f, cell(r, f.name));
    for (const fn of AGGREGATES) {
      if (!q.fields[fn].length) continue;
      out[fn] = Object.fromEntries(q.fields[fn].map((f) => {
        const v = cell(r, `${fn}.${f.name}`);
        return [f.name, v === null || fn === "sum" || fn === "avg" ? v : fromDb(f, v)];
      })) as Record<string, number>;
    }
    return out;
  };
  const rows = read(db, c, { sql, params: b.params });
  return rows instanceof Promise ? rows.then((r) => r.map(decoded)) : rows.map(decoded);
}

/** One row by id, optionally constrained by an access Where (null when filtered out or missing). */
export function findOne(db: DatabaseSync, c: CollectionConfig, id: string, where?: Where): Doc | null {
  return findMany(db, c, { where: andWhere({ id: { equals: id } }, where), limit: 1 })[0] ?? null;
}

function columns(c: CollectionConfig, data: Record<string, unknown>): [Field, SQLInputValue][] {
  return storedFields(c).filter((f) => f.name in data).map((f) => [f, toDb(f, data[f.name]) as SQLInputValue]);
}

/** Inserts the row and returns it as stored (RETURNING *: no read after the write). */
export function insert(db: DatabaseSync, c: CollectionConfig, id: string, data: Record<string, unknown>): Doc {
  const now = nowStamp();
  const cols = columns(c, data);
  noteListed(db, c, cols);
  const names = ['"id"', '"created"', '"updated"', ...cols.map(([f]) => quoteIdent(f.name))];
  const sql = `INSERT INTO ${table(c)} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) RETURNING *`;
  return decode(c, query(db, c.slug, sql, [id, now, now, ...cols.map(([, v]) => v)])[0]);
}

/** Updates the row and returns it as stored, or null when no row has that id (RETURNING *: no read after the write). */
export function update(db: DatabaseSync, c: CollectionConfig, id: string, data: Record<string, unknown>): Doc | null {
  const cols = columns(c, data);
  noteListed(db, c, cols);
  const sets = ['"updated" = ?', ...cols.map(([f]) => `${quoteIdent(f.name)} = ?`)];
  const sql = `UPDATE ${table(c)} SET ${sets.join(", ")} WHERE "id" = ? RETURNING *`;
  const [row] = query(db, c.slug, sql, [nowStamp(), ...cols.map(([, v]) => v), id]);
  return row ? decode(c, row) : null;
}

/** Bound values per statement, under SQLite's default cap of 32766. */
const VARS_PER_STATEMENT = 30000;

/**
 * Updates many rows with one statement per set of written columns (one, when every row writes the same fields),
 * the values bound as a VALUES table, and returns the written records by id. Every row gets the same `updated`.
 */
export function updateMany(
  db: DatabaseSync,
  c: CollectionConfig,
  rows: readonly { id: string; data: Record<string, unknown> }[],
): Map<string, Doc> {
  const out = new Map<string, Doc>();
  const now = nowStamp();
  const groups = new Map<string, { names: string[]; values: SQLInputValue[][] }>();
  for (const r of rows) {
    const cols = columns(c, r.data);
    noteListed(db, c, cols);
    const key = cols.map(([f]) => f.name).join("\u0000");
    let g = groups.get(key);
    if (!g) groups.set(key, g = { names: cols.map(([f]) => f.name), values: [] });
    g.values.push([r.id, ...cols.map(([, v]) => v)]);
  }
  for (const { names, values } of groups.values()) {
    const perRow = names.length + 1;
    const perStatement = Math.max(1, Math.floor((VARS_PER_STATEMENT - 1) / perRow));
    const cte = ['"id"', ...names.map(quoteIdent)].join(", ");
    const sets = ['"updated" = ?', ...names.map((n) => `${quoteIdent(n)} = v.${quoteIdent(n)}`)].join(", ");
    const tuple = `(${Array(perRow).fill("?").join(", ")})`;
    for (let i = 0; i < values.length; i += perStatement) {
      const slice = values.slice(i, i + perStatement);
      const sql = `WITH v(${cte}) AS (VALUES ${Array(slice.length).fill(tuple).join(", ")}) ` +
        `UPDATE ${table(c)} SET ${sets} FROM v WHERE ${table(c)}."id" = v."id" RETURNING *`;
      // Not the statement cache: the row count makes each text different. The VALUES come first in the text, so
      // their parameters too.
      const written = traceQuery("UPDATE", c.slug, sql, () => db.prepare(sql).all(...slice.flat(), now));
      for (const row of written) out.set(String(row.id), decode(c, row as Record<string, unknown>));
    }
  }
  return out;
}

/** Ids of the records of c whose relation field holds id, in no promised order. */
export function idsHolding(db: DatabaseSync, c: CollectionConfig, field: Field, id: string): string[] {
  const f = `x.${quoteIdent(field.name)}`;
  // A list has no index: instr drops the rows without the id's text before json_each has to parse the others.
  const holds = isMany(field)
    ? `instr(${f}, ?) > 0 AND EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(${f}) THEN ${f} ELSE '[]' END) e ` +
      `WHERE e.value = ?)`
    : `${f} = ?`;
  const params = isMany(field) ? [JSON.stringify(id), id] : [id];
  return query(db, c.slug, `SELECT x."id" FROM ${table(c)} x WHERE ${holds}`, params).map((r) => String(r.id));
}

/** Deletes of one transaction that scan a list relation before its ids are read into memory: one scan costs less. */
const SCANS_BEFORE_SET = 20;

/** The ids each list relation of c holds, read once per transaction. May have ids no longer there, never lacks one. */
const listedIds = (db: DatabaseSync, c: CollectionConfig) =>
  txState(db, `listed:${c.slug}`, () => ({ asked: new Map<string, number>(), ids: new Map<string, Set<string>>() }));

/** The ids a write puts in the lists already read. */
function noteListed(db: DatabaseSync, c: CollectionConfig, cols: [Field, SQLInputValue][]): void {
  for (const [f, v] of cols) {
    if (f.type !== "relationship" || !isMany(f)) continue;
    const set = listedIds(db, c).ids.get(f.name);
    if (set) { for (const id of JSON.parse(String(v || "[]"))) set.add(id); }
  }
}

/**
 * Whether a list relation of c may hold id: true asks for the scan of idsHolding, false saves it. Deleting thousands
 * of records in one transaction would otherwise read every list once per record.
 * shortcut: raw SQL that puts an id in a list after the set was read is not seen; it stays there, as before 0.10.0.
 */
export function mayBeListed(db: DatabaseSync, c: CollectionConfig, field: Field, id: string): boolean {
  const { asked, ids } = listedIds(db, c);
  const n = (asked.get(field.name) ?? 0) + 1;
  asked.set(field.name, n);
  if (n <= SCANS_BEFORE_SET) return true;
  let set = ids.get(field.name);
  if (!set) {
    const f = `x.${quoteIdent(field.name)}`;
    const sql = `SELECT DISTINCT e.value AS id FROM ${table(c)} x, ` +
      `json_each(CASE WHEN json_valid(${f}) THEN ${f} ELSE '[]' END) e`;
    ids.set(field.name, set = new Set(query(db, c.slug, sql, []).map((r) => String(r.id))));
    // A savepoint undone after this read may put back an id the set never saw.
    afterRollback(db, () => ids.clear());
  }
  return set.has(id);
}

export function remove(db: DatabaseSync, c: CollectionConfig, id: string): void {
  const sql = `DELETE FROM ${table(c)} WHERE "id" = ?`;
  query(db, c.slug, sql, [id]);
}

/** Deletes the rows with these ids in one statement. */
export function removeMany(db: DatabaseSync, c: CollectionConfig, ids: readonly string[]): void {
  const sql = `DELETE FROM ${table(c)} WHERE "id" IN (SELECT value FROM json_each(?))`;
  query(db, c.slug, sql, [JSON.stringify(ids)]);
}

/** Whether a row has this id, reading only the primary key's index. */
export function exists(db: DatabaseSync, c: CollectionConfig, id: string): boolean {
  const sql = `SELECT 1 FROM ${table(c)} WHERE "id" = ?`;
  return query(db, c.slug, sql, [id]).length > 0;
}

/** Whether another row already holds value in field (the unique check validate() cannot see). */
export function taken(db: DatabaseSync, c: CollectionConfig, f: Field, value: unknown, exceptId: string): boolean {
  const sql = `SELECT 1 FROM ${table(c)} WHERE ${quoteIdent(f.name)} = ? AND "id" != ? LIMIT 1`;
  return query(db, c.slug, sql, [toDb(f, value) as SQLInputValue, exceptId]).length > 0;
}

/** The id of a row holding value in the column, for a column with a unique index. */
export function idBy(db: DatabaseSync, c: CollectionConfig, f: Field, value: unknown): string | undefined {
  const sql = `SELECT "id" FROM ${table(c)} WHERE ${quoteIdent(f.name)} = ? LIMIT 1`;
  return query(db, c.slug, sql, [toDb(f, value) as SQLInputValue])[0]?.id as string | undefined;
}

/**
 * Whether every id exists in the target collection's table: one statement for the whole list, so a multi relation
 * of fifty ids (a volume's Pecas) costs one read, not fifty.
 */
export function allExist(db: DatabaseSync, targetSlug: string, ids: string[]): boolean {
  const unicos = [...new Set(ids)];
  if (!unicos.length) return true;
  const sql = `SELECT count(*) AS n FROM ${table({ slug: targetSlug })} WHERE "id" IN (SELECT value FROM json_each(?))`;
  return Number(query(db, targetSlug, sql, [JSON.stringify(unicos)])[0].n) === unicos.length;
}

/** The raw row (stored columns as SQLite has them), for relaying a delete to another thread. */
export function selectRow(db: DatabaseSync, slug: string, id: string): Row | undefined {
  const sql = `SELECT * FROM ${table({ slug })} WHERE "id" = ?`;
  return prepared(db, sql).get(id) as Row | undefined;
}

/** Puts a raw row back as it was (selectRow's output); only inside a transaction that will roll it back. */
export function reinsertRow(db: DatabaseSync, slug: string, row: Row): void {
  const names = Object.keys(row);
  const sql = `INSERT INTO ${table({ slug })} (${names.map(quoteIdent).join(", ")}) VALUES (${
    names.map(() => "?").join(", ")
  })`;
  db.prepare(sql).run(...names.map((n) => row[n] as SQLInputValue));
}
