import type { CollectionConfig, Doc } from "../../core/types.ts";
import { tx } from "../../core/db.ts";
import { ApiError } from "../../core/errors.ts";
import { durationMs, expiredWhere } from "../../core/expire.ts";
import { collections } from "../../core/registry.ts";
import { stamp } from "../../core/time.ts";
import { notifyDeleting } from "../../engine/events.ts";
import * as sql from "../../store/sqlite.ts";
import type { Store } from "../../store/mod.ts";
import { CLEANUP_BATCH, yieldLoop } from "./batched_delete.ts";

/** Records deleted one by one between two pauses. */
const STORE_BATCH = 100;
/** Unexpected failures of one collection before its run gives up: the records are not what is wrong. */
const MAX_FAILURES = 20;

/**
 * Deletes the expired records of every collection that declares `expire`; returns how many. One collection failing
 * does not stop the others, and what is left goes in the next run.
 */
export async function expireRecords(store: Store, signal?: AbortSignal): Promise<number> {
  let removed = 0;
  const errors: Error[] = [];
  for (const c of collections) {
    if (!c.expire) continue;
    try {
      removed += await (plain(c) ? expireInBatches : expireOneByOne)(store, c, signal);
    } catch (e) {
      if (stopped(e, signal)) throw e;
      errors.push(new Error(`${c.slug}: ${(e as Error)?.message ?? e}`, { cause: e }));
    }
  }
  if (errors.length) throw new AggregateError(errors, errors.map((e) => e.message).join("; "));
  return removed;
}

/**
 * Whether deleting the row is all a delete does: no files, no delete hooks, no sessions, and no relation (a list
 * included) of any collection to look after. Everything else goes through the store.
 */
function plain(c: CollectionConfig): boolean {
  return !c.auth && !c.hooks?.beforeDelete?.length && !c.hooks?.afterDelete?.length &&
    !c.fields.some((f) => f.type === "file") &&
    !collections.some((x) => !x.view && x.fields.some((f) => f.type === "relationship" && f.relationTo === c.slug));
}

/** What one run looks for in c, against one cutoff. */
function expiry(store: Store, c: CollectionConfig) {
  const { field, after } = c.expire!;
  const cutoff = Date.now() - durationMs(after)!;
  const where = expiredWhere(c.expire!, stamp(new Date(cutoff)));
  return {
    /** The oldest candidates past the first `offset`, which are the ones this run found and kept. */
    page: (offset: number, limit: number): Doc[] =>
      sql.findMany(store.db, c, { where, orderBy: [{ field }], limit, offset }),
    /** A date field keeps the text it was sent, whose offset the SQL comparison does not see. */
    due: (d: Doc) => Date.parse(String(d[field])) < cutoff,
    read: (id: string) => sql.findOne(store.db, c, id, where),
  };
}

/**
 * Plain collections: each batch is read and deleted in one short transaction. Realtime clients still get one delete
 * event per record, after the commit, as from the store.
 */
async function expireInBatches(store: Store, c: CollectionConfig, signal?: AbortSignal): Promise<number> {
  const { db } = store;
  const { page, due } = expiry(store, c);
  let removed = 0, kept = 0;
  for (;;) {
    signal?.throwIfAborted();
    const found = await tx(db, async () => {
      const docs = page(kept, CLEANUP_BATCH);
      const ids = docs.filter(due).map((d) => d.id);
      const announce: (() => void)[] = [];
      for (const id of ids) announce.push(await notifyDeleting({ db, collection: c, id, action: "delete" }));
      if (ids.length) sql.removeMany(db, c, ids);
      for (const send of announce) send();
      return { total: docs.length, removed: ids.length };
    });
    removed += found.removed;
    kept += found.total - found.removed;
    if (found.total < CLEANUP_BATCH) return removed;
    await yieldLoop();
  }
}

/**
 * Through the store, a transaction per record. A record that a hook or a relation refuses to let go is kept and tried
 * again by the next run; any other failure keeps it too and fails the job at the end, once the rest is gone.
 */
async function expireOneByOne(store: Store, c: CollectionConfig, signal?: AbortSignal): Promise<number> {
  const { page, due, read } = expiry(store, c);
  const records = store.collection(c.slug);
  const failures: unknown[] = [];
  let removed = 0, kept = 0;
  for (;;) {
    const docs = page(kept, STORE_BATCH);
    for (const { id } of docs) {
      signal?.throwIfAborted();
      try {
        const outcome = await tx(store.db, async () => {
          // Read again under the lock: a write since the page was read may have renewed it.
          const now = read(id);
          if (!now) return "gone";
          if (!due(now)) return "kept";
          await records.delete(id);
          return "removed";
        });
        if (outcome === "removed") removed++;
        else if (outcome === "kept") kept++;
      } catch (e) {
        if (stopped(e, signal)) throw e;
        kept++;
        if (!refused(e) && failures.push(e) >= MAX_FAILURES) break;
      }
    }
    if (docs.length < STORE_BATCH || failures.length >= MAX_FAILURES) break;
    await yieldLoop();
  }
  if (failures.length) {
    const first = (failures[0] as Error)?.message ?? failures[0];
    throw new Error(`${failures.length} record(s) could not be deleted, the first: ${first}`, { cause: failures[0] });
  }
  return removed;
}

/** A hook's own refusal, or a record another one still needs. */
const refused = (e: unknown) =>
  e instanceof ApiError || /FOREIGN KEY constraint failed/i.test((e as Error)?.message ?? "");

/** The job itself is over: nothing it does from here on would commit. */
const stopped = (e: unknown, signal?: AbortSignal) =>
  !!signal?.aborted || (e instanceof ApiError && (e.code === "lease_lost" || e.code === "job_canceled"));
