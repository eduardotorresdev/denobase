import type { CollectionConfig, Field, Where, WhereOp } from "../core/types.ts";
import { badRequest } from "../core/errors.ts";
import { isMany, quoteIdent } from "../schema/mod.ts";
import { type SearchNarrowing, searchSql } from "./search.ts";

/** Parameterized SQL fragment; joins carry LEFT JOINs needed by dotted relation paths. */
export interface SqlFragment {
  sql: string;
  params: (string | number | null)[];
  joins: string[];
  /** A join to a view may repeat a row (nothing holds its id to a key). */
  fansOut?: boolean;
}

type Param = string | number | null;

interface Ctx {
  all: CollectionConfig[];
  params: Param[];
  joins: string[];
  /** Same relation path reuses one join so `cargo.a && cargo.b` stays one row. */
  joinAliases: Map<string, string>;
  counter: { n: number; fansOut?: boolean };
  /** Values become SQL literals instead of params: a CREATE VIEW cannot bind parameters. */
  inline?: boolean;
  /** Alias prefix, so a Where compiled next to another fragment (a PB rule join) cannot reuse its aliases. */
  prefix?: string;
  /** Search indexes of the db the fragment will run on. */
  search?: SearchNarrowing;
}

/** Implicit columns every table has, plus auth columns; hidden auth columns are deliberately absent. */
const SYSTEM_FIELDS: Field[] = [
  { name: "id", type: "text" },
  { name: "created", type: "date" },
  { name: "updated", type: "date" },
];
const AUTH_FIELDS: Field[] = [
  { name: "email", type: "email" },
  { name: "emailVisibility", type: "checkbox" },
  { name: "verified", type: "checkbox" },
];

const COMPARE: Record<string, string> = {
  greater_than: ">",
  less_than: "<",
  greater_than_equal: ">=",
  less_than_equal: "<=",
};
const OPS = new Set(["equals", "not_equals", "in", "not_in", "like", "not_like", "exists", ...Object.keys(COMPARE)]);

/** Fields reachable from queries: hidden and virtual ones never are, so filters cannot probe secrets. */
export function queryableField(c: CollectionConfig, name: string): Field | undefined {
  const f = [...SYSTEM_FIELDS, ...(c.auth ? AUTH_FIELDS : []), ...c.fields].find((x) => x.name === name);
  return f && !f.hidden && !f.virtual ? f : undefined;
}

const newCtx = (all: CollectionConfig[], opts: Pick<Ctx, "inline" | "prefix" | "search"> = {}): Ctx => ({
  all,
  params: [],
  joins: [],
  joinAliases: new Map(),
  counter: { n: 0 },
  ...opts,
});

/** Compiles a Payload Where against a collection (resolving dotted relation paths) to SQL. */
export function whereToSql(
  c: CollectionConfig,
  w: Where,
  all: CollectionConfig[],
  search?: SearchNarrowing,
): SqlFragment {
  return whereToSqlAt(c, c.slug, w, all, undefined, search);
}

/** Like whereToSql, but rooted at a join alias (a joined collection's read rule, PB's listRuleJoins). */
export function whereToSqlAt(
  c: CollectionConfig,
  alias: string,
  w: Where,
  all: CollectionConfig[],
  prefix?: string,
  search?: SearchNarrowing,
): SqlFragment {
  const ctx = newCtx(all, { prefix, search });
  const sql = compileWhere(ctx, quoteIdent(alias), c, w, 0);
  return { sql, params: ctx.params, joins: ctx.joins, fansOut: ctx.counter.fansOut };
}

function compileWhere(ctx: Ctx, alias: string, c: CollectionConfig, w: Where, depth: number): string {
  if (depth > 32) throw badRequest("Filter is too deeply nested.");
  if (!w || typeof w !== "object" || Array.isArray(w)) throw badRequest("Invalid where.");
  const parts: string[] = [];
  for (const [key, val] of Object.entries(w)) {
    if (val === undefined) continue;
    if (key === "and" || key === "or") {
      if (!Array.isArray(val)) throw badRequest(`Invalid "${key}" clause.`);
      const subs = val.map((s) => compileWhere(ctx, alias, c, s, depth + 1));
      if (subs.length === 0) continue;
      parts.push(`(${subs.join(key === "and" ? " AND " : " OR ")})`);
      continue;
    }
    if (typeof val !== "object" || Array.isArray(val) || val === null) {
      throw badRequest(`Invalid condition on "${key}".`);
    }
    for (const [op, v] of Object.entries(val as WhereOp)) {
      if (v === undefined) continue;
      if (!OPS.has(op)) throw badRequest(`Unknown operator "${op}".`);
      parts.push(compilePath(ctx, alias, c, key.split("."), op, v));
    }
  }
  return parts.length === 0 ? "1=1" : parts.length === 1 ? parts[0] : `(${parts.join(" AND ")})`;
}

function nextAlias(ctx: Ctx, prefix: string): string {
  return quoteIdent(`${ctx.prefix ?? ""}${prefix}${++ctx.counter.n}`);
}

function targetOf(ctx: Ctx, f: Extract<Field, { type: "relationship" }>): CollectionConfig {
  const target = ctx.all.find((x) => x.slug === f.relationTo);
  if (!target) throw badRequest(`Unknown relation target "${f.relationTo}".`);
  return target;
}

/**
 * The alias a single relation's row is joined under; the same path from the same row reuses its join. Named and written
 * as the PB compiler does it, so a Where and a filter or sort on one relation are the same join.
 */
function joinOne(ctx: Ctx, alias: string, f: Field, target: CollectionConfig): string {
  const col = `${alias}.${quoteIdent(f.name)}`;
  let ja = ctx.joinAliases.get(col);
  if (!ja) {
    ctx.joinAliases.set(col, ja = quoteIdent(`${ctx.prefix ?? ""}${alias.slice(1, -1)}_${f.name}`));
    if (target.view) ctx.counter.fansOut = true;
    ctx.joins.push(`LEFT JOIN ${quoteIdent(target.slug)} ${ja} ON ${ja}."id" = ${col}`);
  }
  return ja;
}

function compilePath(ctx: Ctx, alias: string, c: CollectionConfig, segs: string[], op: string, v: unknown): string {
  const [name, ...rest] = segs;
  const f = queryableField(c, name);
  if (!f) throw badRequest(`Invalid filter field "${segs.join(".")}" on "${c.slug}".`);
  const col = `${alias}.${quoteIdent(f.name)}`;
  if (rest.length === 0) {
    if (isMany(f)) return arrayCond(ctx, col, f, op, v);
    // Only the base row's own fields: PB's filters narrow no other either.
    const found = op === "like" && alias === quoteIdent(c.slug) ? ctx.search?.(c, f, likePattern(v)) : undefined;
    if (!found) return scalarCond(ctx, col, f, op, v);
    return `(${searchSql(alias, found.table, push(ctx, found.match))} AND ${scalarCond(ctx, col, f, op, v)})`;
  }
  if (f.type !== "relationship") throw badRequest(`"${name}" is not a relation.`);
  const target = targetOf(ctx, f);
  if (!f.hasMany) return compilePath(ctx, joinOne(ctx, alias, f, target), target, rest, op, v);
  // hasMany relation: any related row matching makes the record match, like PB's multi-match default.
  const je = nextAlias(ctx, "e");
  const t = nextAlias(ctx, "t");
  const sub: Ctx = { ...ctx, joins: [], joinAliases: new Map() };
  const cond = compilePath(sub, t, target, rest, op, v);
  return `EXISTS (SELECT 1 FROM json_each(COALESCE(${col}, '[]')) AS ${je} JOIN ${
    quoteIdent(target.slug)
  } AS ${t} ON ${t}."id" = ${je}."value" ${sub.joins.join(" ")} WHERE ${cond})`;
}

function toParam(f: Field, v: unknown): Param {
  if (v === null || v === undefined) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (f.type === "checkbox" && (v === "true" || v === "false")) return v === "true" ? 1 : 0;
  // The db keeps dates as text in PB layout ("2006-01-02 15:04:05.000Z"); ISO "T" would compare wrong.
  if (v instanceof Date) return v.toISOString().replace("T", " ");
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw badRequest("Invalid number in filter.");
    return v;
  }
  if (typeof v === "string") return v;
  return JSON.stringify(v);
}

function likePattern(v: unknown): string {
  const s = String(v ?? "");
  // PB rule: a value with % is a caller-supplied pattern; otherwise match as substring with wildcards escaped.
  return s.includes("%") ? s : `%${s.replace(/[\\%_]/g, (m) => "\\" + m)}%`;
}

function push(ctx: Ctx, p: Param): string {
  if (ctx.inline) return literal(p);
  ctx.params.push(p);
  return "?";
}

/** SQL literal for an already type-checked param; strings are quoted with '' doubling, the only escape SQLite has. */
function literal(p: Param): string {
  if (p === null) return "NULL";
  if (typeof p === "number") return String(p);
  return `'${p.replaceAll("'", "''")}'`;
}

/** The body of IN (...), "" for an empty list. */
function list(ctx: Ctx, f: Field, v: unknown, op: string): string {
  if (!Array.isArray(v)) throw badRequest(`"${op}" expects an array.`);
  const params = v.map((x) => toParam(f, x));
  // One JSON parameter for lists of one kind: a single statement for every size, and no cap on how many values.
  const kind = typeof params[0];
  if (!ctx.inline && params.length > 1 && params.every((p) => p !== null && typeof p === kind)) {
    return `SELECT value FROM json_each(${push(ctx, JSON.stringify(params))})`;
  }
  return params.map((p) => push(ctx, p)).join(", ");
}

/** An empty single relation is stored NULL (its foreign key) but may be '' in data migrated from PB. */
const emptyRelation = (f: Field, v: unknown) => f.type === "relationship" && !f.hasMany && v === "";

function scalarCond(ctx: Ctx, e: string, f: Field, op: string, v: unknown): string {
  if (op === "equals" && emptyRelation(f, v)) return `(${e} IS NULL OR ${e} = '')`;
  if (op === "not_equals" && emptyRelation(f, v)) return `(${e} IS NOT NULL AND ${e} <> '')`;
  switch (op) {
    case "equals": {
      const p = toParam(f, v);
      return p === null ? `${e} IS NULL` : `${e} = ${push(ctx, p)}`;
    }
    case "not_equals": {
      const p = toParam(f, v);
      return p === null ? `${e} IS NOT NULL` : `(${e} IS NULL OR ${e} <> ${push(ctx, p)})`;
    }
    case "in": {
      const ph = list(ctx, f, v, op);
      return ph ? `${e} IN (${ph})` : "0=1";
    }
    case "not_in": {
      const ph = list(ctx, f, v, op);
      return ph ? `(${e} IS NULL OR ${e} NOT IN (${ph}))` : "1=1";
    }
    case "like":
      return `fold(${e}) LIKE fold(${push(ctx, likePattern(v))}) ESCAPE '\\'`;
    case "not_like":
      return `(${e} IS NULL OR fold(${e}) NOT LIKE fold(${push(ctx, likePattern(v))}) ESCAPE '\\')`;
    case "exists":
      return v ? `(${e} IS NOT NULL AND ${e} <> '')` : `(${e} IS NULL OR ${e} = '')`;
    default:
      return `${e} ${COMPARE[op]} ${push(ctx, toParam(f, v))}`;
  }
}

/** hasMany columns hold JSON arrays; operators apply to elements, mirroring PB's any-of match. */
function arrayCond(ctx: Ctx, e: string, f: Field, op: string, v: unknown): string {
  const each = (cond: (x: string) => string) => {
    const je = nextAlias(ctx, "e");
    return `EXISTS (SELECT 1 FROM json_each(COALESCE(${e}, '[]')) AS ${je} WHERE ${cond(`${je}."value"`)})`;
  };
  if (op === "exists") return `json_array_length(COALESCE(${e}, '[]')) ${v ? ">" : "="} 0`;
  if (op.startsWith("not_")) return `NOT ${each((x) => scalarCond(ctx, x, f, op.slice(4), v))}`;
  return each((x) => scalarCond(ctx, x, f, op, v));
}

/** Joins and column expressions shared by a whole view query, so equal relation paths reuse one join. */
export interface PathScope {
  ctx: Ctx;
  alias: string;
  c: CollectionConfig;
}

export function pathScope(c: CollectionConfig, all: CollectionConfig[]): PathScope {
  return {
    ctx: newCtx(all, { inline: true }),
    alias: quoteIdent(c.slug),
    c,
  };
}

/** Column expression and field of a dotted path through single relations; views select and group by these. */
export function resolvePath(scope: PathScope, path: string): { sql: string; field: Field } {
  let { alias, c } = scope;
  const segs = path.split(".");
  for (const [i, seg] of segs.entries()) {
    const f = queryableField(c, seg);
    if (!f) throw badRequest(`Invalid field "${path}" on "${scope.c.slug}".`);
    if (i === segs.length - 1) return { sql: `${alias}.${quoteIdent(f.name)}`, field: f };
    if (f.type !== "relationship" || f.hasMany) throw badRequest(`"${seg}" in "${path}" is not a single relation.`);
    c = targetOf(scope.ctx, f);
    alias = joinOne(scope.ctx, alias, f, c);
  }
  throw badRequest(`Invalid field "${path}".`);
}

/** WHERE body compiled into the scope (literals inlined, joins shared). */
export function scopedWhere(scope: PathScope, w: Where): string {
  return compileWhere(scope.ctx, scope.alias, scope.c, w, 0);
}
