import { DirectUpload } from "../files/direct.ts";
import { thumbsDir, thumbsFor } from "../files/thumbs.ts";
import { type ChangedItem, type CollectionConfig, type Doc, LOCKED, type Req } from "../core/types.ts";
import { badRequest, notFound } from "../core/errors.ts";
import { afterCommit, afterRollback, writeTx } from "../core/db.ts";
import * as sql from "../store/sqlite.ts";
import { allFields } from "./fields.ts";
import { validate } from "./validate.ts";
import { authInput } from "./auth.ts";
import { notifyChanged, notifyDeleting } from "./events.ts";
import { type FileChanges, fileNames, prepareFiles, recordDir } from "./files.ts";
import { applyModifiers } from "./modifiers.ts";
import { access, bypass, canManage, coll, guarded, locked, writable } from "./access.ts";
import type { WriteArgs } from "./args.ts";
import { guardLoop, runAfterChange, runCollHooks, runFieldHooks, traceHook } from "./hooks.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { checkDb, forgetFoundRelations, known, recordId, withDefaults } from "./input.ts";
import { present } from "./present.ts";
import { ensureSingleton, refuseSingletonDelete } from "./singleton.ts";
import { uniqueAsPb } from "./unique.ts";

/** `record.<op> <collection>` span around a write pipeline. */
function traceRecord<T>(op: string, collection: string, id: string | undefined, fn: () => Promise<T>): Promise<T> {
  return traced(`record.${op} ${collection}`, {
    attributes: { "denobase.collection": collection, "denobase.record.id": id },
  }, fn);
}

/** Runs beforeValidate -> validate -> beforeChange -> insert -> afterChange inside one tx. */
export function create(a: WriteArgs): Promise<Doc> {
  return traceRecord(
    "create",
    a.collection,
    undefined,
    () => guardLoop(`${a.collection}.create`, false, () => createRecord(a)),
  );
}

async function createRecord(a: WriteArgs): Promise<Doc> {
  const c = coll(a.collection);
  writable(c);
  const req = a.req;
  return await writeTx(req.db, async () => {
    const manage = !!c.auth && await canManage(c, { req, user: req.user, data: a.data }, a.overrideAccess);
    const input = applyModifiers(
      c,
      await authInput(c, a.data, "create", !!a.overrideAccess, undefined, manage, a.guest),
    );
    const data = withDefaults(c, known(c, input));
    if (!bypass(req, a.overrideAccess)) {
      // A Where makes no sense for a row that does not exist yet, so only true allows.
      const r = await access(c, "create", { req, user: req.user, data });
      if (r === LOCKED) throw locked();
      // PB answers a create rule that evaluates false with this 400, never 403.
      if (r !== true) throw badRequest("Failed to create record.");
    }
    // The id comes after the first hooks, which may still refuse the record.
    const doc = await save(req, c, data, () => recordId(req, c, a.data.id, a.overrideAccess));
    return present(c, doc, a);
  });
}

/** PATCH semantics: only sent keys change; validation runs on the merged record. */
export function update(a: WriteArgs & { id: string }): Promise<Doc> {
  const run = () => guardLoop(`${a.collection}.update:${a.id}`, true, () => updateRecord(a));
  return traceRecord("update", a.collection, a.id, run);
}

async function updateRecord(a: WriteArgs & { id: string }): Promise<Doc> {
  const c = coll(a.collection);
  writable(c);
  const req = a.req;
  return await writeTx(req.db, async () => {
    const original = await guarded(req, c, "update", a.id, a.overrideAccess, known(c, a.data));
    return present(c, await applyUpdate(c, req, a, original), a);
  });
}

/** The update pipeline from the read original on: hooks, validation, the write, afterChange and realtime. */
async function applyUpdate(c: CollectionConfig, req: Req, a: WriteArgs & { id: string }, original: Doc): Promise<Doc> {
  let data = known(c, a.data);
  // A guest being upgraded sets its own first email and password.
  const manage = !!c.auth &&
    (!!a.guest || await canManage(c, { req, user: req.user, id: a.id, data }, a.overrideAccess));
  const input = await authInput(c, { ...a.data, ...data }, "update", !!a.overrideAccess, original, manage, a.guest);
  data = known(c, applyModifiers(c, input, original));
  if (!bypass(req, a.overrideAccess)) {
    for (const f of allFields(c)) {
      if (!(f.name in data) || !f.access?.update) continue;
      // Payload drops fields the caller may not update instead of failing the whole write.
      if (!(await f.access.update({ req, user: req.user, id: a.id, data, doc: original }))) delete data[f.name];
    }
  }
  return await save(req, c, data, () => a.id, original);
}

/**
 * What create and update share once data is known and allowed: before hooks, validation, files, the write (an update
 * when there is an original), after hooks and realtime.
 */
async function save(
  req: Req,
  c: CollectionConfig,
  data: Record<string, unknown>,
  idOf: () => string,
  originalDoc?: Doc,
): Promise<Doc> {
  const operation = originalDoc ? "update" : "create";
  const before = async (phase: "beforeValidate" | "beforeChange") => {
    await runFieldHooks(req, c, phase, data, operation, originalDoc);
    data = known(c, await runCollHooks(req, c, phase, data, operation, originalDoc));
  };
  await before("beforeValidate");
  const id = idOf();
  const errs = {};
  const files = await prepareFiles(c, data, originalDoc, errs);
  validate(c, { ...originalDoc, ...data }, operation, errs);
  checkDb(req, c, data, operation, id, originalDoc);
  await before("beforeChange");
  // PB's FileField uploads before the row is written and deletes the new files if the save or commit fails.
  await storeFiles(req, c, id, files);
  let doc = uniqueAsPb(
    c,
    operation,
    () => originalDoc ? sql.update(req.db, c, id, data)! : sql.insert(req.db, c, id, data),
  );
  doc = await runAfterChange(c, { req, collection: c, operation, data, originalDoc, doc });
  await afterChangeMany(req, c, operation, [{ data, originalDoc, doc }]);
  notifyChanged({ db: req.db, collection: c, id, action: operation });
  return doc;
}

/** The collection's afterChangeMany hooks over the records one write call wrote. */
async function afterChangeMany(
  req: Req,
  c: CollectionConfig,
  operation: "create" | "update",
  items: readonly ChangedItem[],
): Promise<void> {
  const hooks = c.hooks?.afterChangeMany ?? [];
  if (!hooks.length || !items.length) return;
  await traceHook(c, "afterChangeMany", hooks.length, async () => {
    for (const h of hooks) await h({ req, collection: c, operation, items });
  });
}

/**
 * Whether updateMany may write the rows in one statement: nothing has to run per row around the write (no before
 * hooks, no afterChange, no field hooks, no auth or file handling) and no id repeats (a repeat chains on the previous
 * write). What runs after the write is afterChangeMany, once, with every record.
 */
function emConjunto(c: CollectionConfig, items: readonly { id: string; data: Record<string, unknown> }[]): boolean {
  const h = c.hooks ?? {};
  if (c.auth || h.beforeValidate?.length || h.beforeChange?.length || h.afterChange?.length) return false;
  for (const f of allFields(c)) {
    if (f.hooks?.beforeValidate?.length || f.hooks?.beforeChange?.length) return false;
    if (f.type === "file" && items.some((it) => f.name in it.data)) return false;
  }
  return new Set(items.map((it) => it.id)).size === items.length;
}

/**
 * The set path of updateMany: each item is checked in memory exactly as update checks it (modifiers, validation on
 * the merged record, unique and relation checks), then every row is written by one statement and afterChangeMany
 * runs once with all of them. Any item failing fails the whole call before anything is written.
 */
async function updateEmConjunto(
  c: CollectionConfig,
  req: Req,
  items: readonly { id: string; data: Record<string, unknown> }[],
  originals: Map<string, Doc>,
): Promise<void> {
  const prontos: { id: string; data: Record<string, unknown>; original: Doc }[] = [];
  for (const it of items) {
    const original = originals.get(it.id);
    if (!original) throw notFound();
    const data = known(c, applyModifiers(c, known(c, it.data), original));
    const errs = {};
    validate(c, { ...original, ...data }, "update", errs);
    checkDb(req, c, data, "update", it.id, original);
    prontos.push({ id: it.id, data, original });
  }
  const docs = sql.updateMany(req.db, c, prontos);
  const changed: ChangedItem[] = prontos.map((p) => ({ data: p.data, originalDoc: p.original, doc: docs.get(p.id)! }));
  await afterChangeMany(req, c, "update", changed);
  for (const p of prontos) notifyChanged({ db: req.db, collection: c, id: p.id, action: "update" });
}

/** Ids per read below SQLite's variable cap. */
const ORIGINALS_PER_READ = 500;

/**
 * Many updates in one transaction, each through the full pipeline in order. On the system store the originals are
 * read in one statement per slice instead of one per item, and nothing is presented back; under a user's rules each
 * item is a plain update. A hook of the batch that writes another row of the same batch leaves that row's original
 * as read at the start.
 */
export function updateMany(
  a: Omit<WriteArgs, "data"> & { items: readonly { id: string; data: Record<string, unknown> }[] },
): Promise<void> {
  return traced(`record.updateMany ${a.collection}`, {
    attributes: { "denobase.collection": a.collection, "denobase.record.count": a.items.length },
  }, async () => {
    const c = coll(a.collection);
    writable(c);
    const req = a.req;
    await writeTx(req.db, async () => {
      if (!bypass(req, a.overrideAccess)) {
        for (const it of a.items) await updateRecord({ ...a, id: it.id, data: it.data });
        return;
      }
      await ensureSingleton(req, c);
      const ids = [...new Set(a.items.map((it) => it.id))];
      const originals = new Map<string, Doc>();
      for (let i = 0; i < ids.length; i += ORIGINALS_PER_READ) {
        const where = { id: { in: ids.slice(i, i + ORIGINALS_PER_READ) } };
        for (const d of sql.findMany(req.db, c, { where })) originals.set(d.id, d);
      }
      if (emConjunto(c, a.items)) return await updateEmConjunto(c, req, a.items, originals);
      for (const it of a.items) {
        const original = originals.get(it.id);
        if (!original) throw notFound();
        // A later item for the same id starts from this one's write.
        originals.set(it.id, await applyUpdate(c, req, { ...a, id: it.id, data: it.data }, original));
      }
    });
  });
}

export function remove(a: Omit<WriteArgs, "data"> & { id: string }): Promise<void> {
  const run = () => guardLoop(`${a.collection}.delete:${a.id}`, true, () => removeRecord(a));
  return traceRecord("delete", a.collection, a.id, run);
}

async function removeRecord(a: Omit<WriteArgs, "data"> & { id: string }): Promise<void> {
  const c = coll(a.collection);
  writable(c);
  refuseSingletonDelete(c, a.id);
  const req = a.req;
  return await writeTx(req.db, async () => {
    const doc = await guarded(req, c, "delete", a.id, a.overrideAccess);
    const before = c.hooks?.beforeDelete ?? [];
    await traceHook(c, "beforeDelete", before.length, async () => {
      for (const h of before) await h({ req, collection: c, id: a.id, doc });
    });
    await notifyDeleting({ db: req.db, collection: c, id: a.id, action: "delete" });
    sql.remove(req.db, c, a.id);
    forgetFoundRelations(req);
    // PB deletes a record's files only once the delete is committed.
    if (fileNames(c, doc).length) {
      const dir = recordDir(c, a.id);
      const { storage } = req.store;
      // In-flight thumb generations of this record are canceled and awaited first, so none lands after the sweep.
      afterCommit(
        req.db,
        () =>
          void thumbsFor(storage).cancel(dir).then(() => storage.deletePrefix(dir)).catch((e) =>
            logFileDeleteError(dir, e)
          ),
      );
    }
    const after = c.hooks?.afterDelete ?? [];
    await traceHook(c, "afterDelete", after.length, async () => {
      for (const h of after) await h({ req, collection: c, id: a.id, doc });
    });
  });
}

/**
 * After commit the record is gone and nobody awaits the cleanup: a storage failure (S3 down, 5xx) must only be
 * logged, as PB does, since an unhandled rejection would end the process.
 */
function logFileDeleteError(key: string, e: unknown): void {
  console.error("Failed to delete files", key, e);
}

/**
 * PB FileField's save interceptor: uploads before the row is written, inside the tx; if the upload, the write or the
 * commit fails the newly uploaded files are deleted (a partial upload included), and dropped files go only after
 * commit.
 */
async function storeFiles(req: Req, c: CollectionConfig, id: string, files: FileChanges): Promise<void> {
  const { storage } = req.store;
  const dir = recordDir(c, id);
  const uploaded: string[] = [];
  if (files.uploads.length) {
    afterRollback(req.db, () => {
      for (const key of uploaded) void storage.delete(key).catch((e) => logFileDeleteError(key, e));
    });
  }
  for (const u of files.uploads) {
    const key = dir + u.name;
    // Listed before the put: a put that fails midway may still have left an object behind.
    uploaded.push(key);
    // Direct upload hook (src/files/direct.ts): the bytes are in the bucket already, so they are copied there. The
    // temporary object goes only after commit: a write that fails may be sent again with the same ticket.
    if (u.file instanceof DirectUpload) {
      const { file } = u;
      await file.storeAs(storage, key, u.type);
      afterCommit(req.db, () => file.discard());
      continue;
    }
    await storage.put(key, u.file.stream(), { type: u.type });
  }
  if (files.removed.length) {
    afterCommit(req.db, () => {
      for (const n of files.removed) {
        void storage.delete(dir + n).catch((e) => logFileDeleteError(dir + n, e));
        // PB's FileField deletes the file's thumbs with it; generations still running for the file are canceled and
        // awaited first, or one finishing after the sweep would leave an orphaned thumb.
        const thumbs = dir + thumbsDir(n);
        void thumbsFor(storage).cancel(thumbs).then(() => storage.deletePrefix(thumbs)).catch((e) =>
          console.warn("Failed to delete file thumbs", thumbs, e)
        );
      }
    });
  }
}
