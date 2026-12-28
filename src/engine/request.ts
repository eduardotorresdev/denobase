import { type CollectionConfig, LOCKED, type Req } from "../core/types.ts";
import { badRequest, forbidden } from "../core/errors.ts";
import { collectionId, getCollection } from "../core/registry.ts";
import { type CompiledQuery, type RequestInfo, searchOf, type SortField, whereToSqlAt } from "../query/mod.ts";
import { quoteIdent } from "../schema/mod.ts";
import type { Query } from "../store/query.ts";
import { deps } from "./deps.ts";
import { SECRET_FIELDS } from "./fields.ts";
import { access, bypass } from "./access.ts";
import type { FindArgs } from "./args.ts";

/** PB request info for `@request.*` and the compiled filter/sort with the read rules of every joined collection. */

/** PB's auth record as rules see it: hidden fields unhidden except the secrets, plus its collection id/name. */
function authInfo(req: Req): RequestInfo["auth"] {
  const u = req.user;
  if (!u) return null;
  const record: Record<string, unknown> = { ...u.record, id: u.id, collectionName: u.collection };
  for (const k of SECRET_FIELDS) delete record[k];
  const c = deps.collections().find((x) => x.slug === u.collection);
  if (c) record.collectionId = collectionId(c);
  return { collection: u.collection, record };
}

const LIST_PARAMS = ["filter", "sort", "page", "perPage", "expand", "fields"] as const;

/** PB RequestInfo of a list read: GET with the list params as query, unless the caller (realtime) says otherwise. */
export function requestInfo(a: FindArgs): RequestInfo {
  const query: Record<string, unknown> = {};
  for (const k of LIST_PARAMS) if (a[k] !== undefined) query[k] = String(a[k]);
  return { context: "default", method: "GET", query, headers: {}, body: {}, ...a.requestInfo, auth: authInfo(a.req) };
}

/** PB checkForSuperuserOnlyRuleFields: only superusers may use @collection/@request in filter or sort. */
export function checkRuleFields(req: Req, info: RequestInfo, override?: boolean): void {
  if (bypass(req, override)) return;
  for (const param of ["filter", "sort"]) {
    const v = info.query[param];
    if (typeof v !== "string" || !v) continue;
    for (const field of ["@collection.", "@request."]) {
      if (v.includes(field)) throw forbidden(`Only superusers can filter by ${field}`);
    }
  }
}

/** `{:name}` outside quoted text and comments, and not run into what follows (`{:a}.b` stays, and fails to parse). */
const PLACEHOLDER = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\/\/[^\n]*|\{:(\w[\w.]*)\}(?![\w.:])/gs;

/** The names a filter takes from its params. */
export function filterParams(filter: string): string[] {
  return [...new Set([...filter.matchAll(PLACEHOLDER)].flatMap((m) => m[1] ?? []))];
}

/**
 * Binds the `{:name}` of a filter: each becomes an identifier of `@request.query`, which the compiler reads from the
 * request info as a bound parameter, so no value is ever parsed as filter.
 */
export function bindParams(
  filter: string,
  params: Record<string, unknown>,
): { filter: string; query: Record<string, unknown> } {
  const query: Record<string, unknown> = {};
  const names = filterParams(filter);
  for (const [i, name] of names.entries()) {
    const v = Object.hasOwn(params, name) ? params[name] : undefined;
    const value = v instanceof Date ? v.toISOString().replace("T", " ") : v;
    if (value === undefined) throw badRequest(`Missing value for {:${name}} in the filter.`);
    if (value !== null && typeof value === "object") throw badRequest(`{:${name}} in the filter must be one value.`);
    query[`__p${i}`] = value;
  }
  const text = filter.replace(PLACEHOLDER, (raw, name) => name ? `@request.query.__p${names.indexOf(name)}` : raw);
  return { filter: text, query };
}

/**
 * Compiles a PB filter/sort and ANDs in the read rule of every collection it joined (PB listRuleJoins), as
 * `id = '' OR id IS NULL OR (rule)` so a missing relation does not hide the row.
 */
export async function compileRead(
  req: Req,
  c: CollectionConfig,
  input: { filter?: string; sort?: SortField[] },
  request: RequestInfo | null,
  allowHidden: boolean,
): Promise<CompiledQuery | undefined> {
  if (input.filter === undefined && !input.sort?.length) return undefined;
  const all = deps.collections();
  const findCollection = (nameOrId: string) => {
    try {
      return getCollection(nameOrId, all);
    } catch {
      return undefined;
    }
  };
  const search = searchOf(req.db);
  const pb = deps.compilePb(c, input, { collections: all, findCollection, request, allowHidden, search });
  for (const [i, rj] of pb.ruleJoins.entries()) {
    const r = await access(rj.collection, "read", { req, user: req.user });
    if (r === true) continue;
    let cond = "0=1";
    if (r !== false && r !== LOCKED) {
      const f = whereToSqlAt(rj.collection, rj.alias, r, all, `__r${i}_`);
      cond = f.sql;
      pb.joins.push(...f.joins);
      pb.fansOut ||= !!f.fansOut;
      pb.params.push(...f.params);
    }
    const id = `${quoteIdent(rj.alias)}."id"`;
    const and = (w: string) => `${w ? `${w} AND ` : ""}(${id} = '' OR ${id} IS NULL OR (${cond}))`;
    pb.where = and(pb.where);
    if (pb.count) pb.count = { where: and(pb.count.where) };
  }
  return pb;
}

export const sortFields = (q: Query): SortField[] | undefined =>
  q.orderBy?.map((o) => ({ name: o.field, direction: o.direction === "desc" ? "DESC" : "ASC" }));
