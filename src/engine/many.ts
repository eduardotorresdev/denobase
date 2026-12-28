import { type CollectionConfig, type Doc, LOCKED, type Req, type Where } from "../core/types.ts";
import { badRequest } from "../core/errors.ts";
import { writeTx } from "../core/db.ts";
import { andWhere } from "../query/mod.ts";
import * as sql from "../store/sqlite.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { bypass, coll, locked, reach, readWhere, writable } from "./access.ts";
import type { DeletedMany, ManyArgs, UpdatedMany } from "./args.ts";
import { guardLoop } from "./hooks.ts";
import { known } from "./input.ts";
import { checkRuleFields, compileRead, requestInfo } from "./request.ts";
import { ensureSingleton } from "./singleton.ts";
import { slowKeys } from "./stage.ts";
import { applyRemove, applyUpdate, traceRecord, updateMany } from "./write.ts";

/** Update and delete by filter: every matching record the caller may write, each through its own rule and hooks. */

/** Records per call: the other writes of the app wait for the whole transaction. */
const MAX = 1000;
/** Matching records tried per call under a user's rule, for one that refuses nearly all of them. */
const MAX_TRIED = 10_000;

type Op = "update" | "delete";

/** Whether w says anything: no condition at all, or an `or` with an empty side, is the whole table. */
function selects(w: Where | undefined): boolean {
  return Object.entries(w ?? {}).some(([key, v]) =>
    Array.isArray(v)
      // A clause list: every side of an "or" has to say something, one of an "and" is enough.
      ? v.length > 0 && (key === "or" ? v.every(selects) : v.some(selects))
      : !!v && Object.values(v).some((x) => x !== undefined)
  );
}

function limitOf(op: Op, a: ManyArgs): number {
  const refuse = (field: string, code: string, message: string) =>
    badRequest(`Failed to ${op} records.`, { [field]: { code, message } });
  // Never the whole table by accident.
  if (!a.filter?.trim() && !selects(a.where)) throw refuse("filter", "validation_required", "Cannot be blank.");
  const limit = a.limit ?? MAX;
  if (!Number.isInteger(limit) || limit < 1) {
    throw refuse("limit", "validation_invalid_value", "Must be a positive whole number.");
  }
  return Math.min(limit, MAX);
}

/**
 * The ids matching, among what the caller can list: a filter over records they cannot read would tell, by how many it
 * wrote, what is in them.
 */
async function matching(c: CollectionConfig, a: ManyArgs, max: number): Promise<string[]> {
  const { req } = a;
  const where = andWhere(a.where, await readWhere(req, c, a.overrideAccess));
  const info = requestInfo(a);
  checkRuleFields(req, info, a.overrideAccess);
  const filter = a.filter?.trim() || undefined;
  await ensureSingleton(req, c);
  const pb = await compileRead(req, c, { filter }, info, bypass(req, a.overrideAccess));
  return sql.matchingIds(req.db, c, where, pb, max);
}

/**
 * Runs write over the matching records the caller's rule reaches, until limit. What matches is listed once, before the
 * first write; each record is read, and its rule asked, when its turn comes, so one that a hook of an earlier record
 * deleted is passed over. Those the rule refuses are not counted, and a nil rule is the 403 it is by id.
 */
async function each(
  op: Op,
  a: ManyArgs,
  data: Record<string, unknown> | undefined,
  write: (c: CollectionConfig, req: Req, doc: Doc) => Promise<unknown>,
): Promise<{ done: number; hasMore: boolean }> {
  const c = coll(a.collection);
  const limit = limitOf(op, a);
  const all = bypass(a.req, a.overrideAccess);
  if (!all && (!c.access?.[op] || c.access[op] === LOCKED)) throw locked();
  const max = all ? limit + 1 : MAX_TRIED;
  const ids = await matching(c, a, max);
  let done = 0;
  for (const id of ids) {
    // A write of its own to the hooks, like one by id.
    const req = { ...a.req, context: {} };
    const doc = await reach(req, c, op, id, a.overrideAccess, data && known(c, data));
    if (doc === LOCKED) throw locked();
    if (!doc) continue;
    if (done === limit) return { done, hasMore: true };
    await traceRecord(op, c.slug, id, () => guardLoop(`${c.slug}.${op}:${id}`, true, () => write(c, req, doc)));
    done++;
  }
  const cut = ids.length === max;
  // Asking again would stop at the same records: only a narrower filter gets past them.
  if (cut && !done) throw badRequest(`Failed to ${op} records. Too many of those matching are not yours to ${op}.`);
  return { done, hasMore: cut };
}

export function updateWhere(a: ManyArgs & { data: Record<string, unknown> }): Promise<UpdatedMany> {
  return traced(`record.updateWhere ${a.collection}`, {
    attributes: { "denobase.collection": a.collection },
  }, async () => {
    const c = coll(a.collection);
    writable(c);
    const slow = slowKeys(c, a.data);
    if (slow.length) {
      const error = { code: "validation_invalid_value", message: "Cannot be sent to many records at once." };
      throw badRequest("Failed to update records.", Object.fromEntries(slow.map((k) => [k, error])));
    }
    // Every record gets data of its own: a hook that changes a list or a json in place must not reach the next one.
    const own = () => structuredClone(a.data);
    return await writeTx(a.req.db, async () => {
      if (bypass(a.req, a.overrideAccess)) {
        const limit = limitOf("update", a);
        const ids = await matching(c, a, limit + 1);
        const items = ids.slice(0, limit).map((id) => ({ id, data: own() }));
        await updateMany({ collection: c.slug, req: a.req, overrideAccess: a.overrideAccess, items });
        return { updated: items.length, hasMore: ids.length > limit };
      }
      const { done, hasMore } = await each("update", a, a.data, (c, req, doc) => {
        const args = { collection: c.slug, req, id: doc.id, data: own(), overrideAccess: a.overrideAccess };
        return applyUpdate(c, req, args, doc);
      });
      return { updated: done, hasMore };
    });
  });
}

export function removeWhere(a: ManyArgs): Promise<DeletedMany> {
  return traced(`record.deleteWhere ${a.collection}`, {
    attributes: { "denobase.collection": a.collection },
  }, async () => {
    writable(coll(a.collection));
    return await writeTx(a.req.db, async () => {
      const { done, hasMore } = await each("delete", a, undefined, (c, req, doc) => applyRemove(c, req, doc));
      return { deleted: done, hasMore };
    });
  });
}
