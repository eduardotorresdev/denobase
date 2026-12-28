import { type Doc, LOCKED, type Where } from "../core/types.ts";
import { andWhere, parsePbSort } from "../query/mod.ts";
import * as sql from "../store/sqlite.ts";
import { access, bypass, coll, guarded, readWhere } from "./access.ts";
import type { ByIdArgs, FindArgs, ListResult, QueryArgs } from "./args.ts";
import { validPick } from "../query/pick.ts";
import { presentMany } from "./present.ts";
import { ensureSingleton } from "./singleton.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { bindParams, checkRuleFields, compileRead, requestInfo, sortFields } from "./request.ts";

const MAX_PER_PAGE = 1000;

/** Lists with access where ANDed, afterRead hooks and field read access applied. */
export function find(a: FindArgs): Promise<ListResult> {
  return traced(`record.list ${a.collection}`, { attributes: { "denobase.collection": a.collection } }, () => list(a));
}

/** The rows a list may show the reader: its list rule and the caller's where, and the compiled PB filter and sort. */
export async function listScope(a: FindArgs) {
  const c = coll(a.collection);
  // PB: a nil ListRule is 403; a rule that matches nothing is just an empty page.
  const accessWhere = await readWhere(a.req, c, a.overrideAccess);
  await ensureSingleton(a.req, c);
  const info = requestInfo(a);
  checkRuleFields(a.req, info, a.overrideAccess);
  // PB's realtime filter resolver never allows hidden fields, not even for superusers.
  const allowHidden = bypass(a.req, a.overrideAccess) && info.context !== "realtime";
  const sort = a.sort ? parsePbSort(a.sort) : undefined;
  // After checkRuleFields, which judges the filter as the caller wrote it.
  const bound = a.filter && a.params ? bindParams(a.filter, a.params) : undefined;
  const request = bound ? { ...info, query: { ...info.query, ...bound.query } } : info;
  const filter = bound?.filter ?? (a.filter || undefined);
  const pb = await compileRead(a.req, c, { filter, sort }, request, allowHidden);
  return { c, where: andWhere(a.where, accessWhere), pb, info };
}

async function list(a: FindArgs): Promise<ListResult> {
  const { c, where, pb, info } = await listScope(a);
  const perPage = Math.min(Math.max(1, Math.trunc(a.perPage ?? 30)), MAX_PER_PAGE);
  const page = Math.max(1, Math.trunc(a.page ?? 1));
  const offset = (page - 1) * perPage;
  // Only a heavy read is a promise (it runs on the reader thread): the others go on in the same turn, as one read.
  const found = sql.readMany(a.req.db, c, { where, limit: perPage, offset }, pb);
  const raws = found instanceof Promise ? await found : found;
  // A page that is not full is the last one: the total is already known, unless a view repeats ids.
  const last = raws.length < perPage && (raws.length > 0 || page === 1) && sql.uniqueId(c);
  const counted = a.skipTotal ? -1 : last ? offset + raws.length : sql.readCount(a.req.db, c, where, pb);
  const totalItems = counted instanceof Promise ? await counted : counted;
  // PB's realtime sends the whole record when fields does not parse, where a request is a 400.
  const fields = info.context === "realtime" && a.fields && !validPick(a.fields) ? undefined : a.fields;
  const items = await presentMany(c, raws, { ...a, fields });
  const totalPages = a.skipTotal ? -1 : Math.ceil(totalItems / perPage);
  return { page, perPage, totalItems, totalPages, items };
}

/** The store's read: an abstract Query (no PB paging), access ANDed unless overridden, full read pipeline. */
export async function query(a: QueryArgs): Promise<Doc[]> {
  const c = coll(a.collection);
  const q = a.query ?? {};
  const where = andWhere(q.where, await readWhere(a.req, c, a.overrideAccess));
  await ensureSingleton(a.req, c);
  // Sorting goes through the PB compiler so relation paths join like PB sort does.
  const pb = await compileRead(a.req, c, { sort: sortFields(q) }, null, bypass(a.req, a.overrideAccess));
  const found = sql.readMany(a.req.db, c, { ...q, where }, pb);
  const raws = found instanceof Promise ? await found : found;
  return await presentMany(c, raws, { ...a, count: q.withCount?.join(",") });
}

export async function count(a: Omit<QueryArgs, "expand" | "showHidden">): Promise<number> {
  const c = coll(a.collection);
  const where = andWhere(a.query?.where, await readWhere(a.req, c, a.overrideAccess));
  await ensureSingleton(a.req, c);
  return sql.readCount(a.req.db, c, where);
}

/** 404 when missing or filtered out by access (PB hides existence). */
export function findById(a: ByIdArgs): Promise<Doc> {
  return traced(`record.view ${a.collection}`, {
    attributes: { "denobase.collection": a.collection, "denobase.record.id": a.id },
  }, () => view(a));
}

async function view(a: ByIdArgs): Promise<Doc> {
  const c = coll(a.collection);
  const raw = await guarded(a.req, c, "read", a.id, a.overrideAccess);
  return (await presentMany(c, [raw], a))[0];
}

/** Ids per read: the list travels as one parameter, this only bounds what is held at once. */
const IDS_PER_READ = 500;

/**
 * findById for many ids, keyed by id: the read rule still answers per id, and the ids whose rule gives the same answer
 * share one statement. Denied and missing ones are left out, as expand does.
 */
export async function findByIds(
  a: Omit<ByIdArgs, "id" | "fields" | "count"> & { ids: readonly string[] },
): Promise<Map<string, Doc>> {
  const c = coll(a.collection);
  const groups = new Map<string, { where: Where; ids: string[] }>();
  for (const id of a.ids) {
    let where: Where = {};
    if (!bypass(a.req, a.overrideAccess)) {
      const r = await access(c, "read", { req: a.req, user: a.req.user, id });
      if (r === LOCKED || r === false) continue;
      if (r !== true) where = r;
    }
    groups.getOrInsertComputed(JSON.stringify(where), () => ({ where, ids: [] })).ids.push(id);
  }
  const raws: Doc[] = [];
  for (const { where, ids } of groups.values()) {
    for (let i = 0; i < ids.length; i += IDS_PER_READ) {
      const some = { id: { in: ids.slice(i, i + IDS_PER_READ) } };
      raws.push(...sql.findMany(a.req.db, c, { where: andWhere(some, where) }));
    }
  }
  return new Map((await presentMany(c, raws, a)).map((d) => [d.id, d]));
}
