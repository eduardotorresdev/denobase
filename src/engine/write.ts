import { thumbsDir, thumbsFor } from "../files/thumbs.ts";
import { type ChangedItem, type CollectionConfig, type Doc, type Field, LOCKED, type Req } from "../core/types.ts";
import { badRequest, notFound } from "../core/errors.ts";
import { afterCommit, afterRollback, writeTx } from "../core/db.ts";
import * as sql from "../store/sqlite.ts";
import { isMany } from "../schema/mod.ts";
import { deps } from "./deps.ts";
import { allFields } from "./fields.ts";
import { validate } from "./validate.ts";
import { authInput } from "./auth.ts";
import { notifyChanged, notifyDeleting } from "./events.ts";
import { type FileChanges, fileNames, prepareFiles, recordDir } from "./files.ts";
import { applyModifiers } from "./modifiers.ts";
import { access, bypass, canManage, coll, guarded, locked, writable } from "./access.ts";
import type { WriteArgs } from "./args.ts";
import { guardLoop, insideWrite, runAfterChange, runCollHooks, runFieldHooks, traceHook } from "./hooks.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { checkDb, forgetFoundRelations, known, recordId, withDefaults } from "./input.ts";
import { present } from "./present.ts";
import { asList } from "./values.ts";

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
    const input = applyModifiers(c, await authInput(c, a.data, "create", !!a.overrideAccess, undefined, manage));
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
  const manage = !!c.auth && await canManage(c, { req, user: req.user, id: a.id, data }, a.overrideAccess);
  const input = await authInput(c, { ...a.data, ...data }, "update", !!a.overrideAccess, original, manage);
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
 * when there is an original), after hooks and realtime. Unchecked skips validation (PB's SaveNoValidate), not hooks.
 */
async function save(
  req: Req,
  c: CollectionConfig,
  data: Record<string, unknown>,
  idOf: () => string,
  originalDoc?: Doc,
  checked = true,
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
  if (checked) {
    validate(c, { ...originalDoc, ...data }, operation, errs);
    checkDb(req, c, data, operation, id, originalDoc);
  }
  await before("beforeChange");
  // PB's FileField uploads before the row is written and deletes the new files if the save or commit fails.
  await storeFiles(req, c, id, files);
  let doc = originalDoc ? sql.update(req.db, c, id, data)! : sql.insert(req.db, c, id, data);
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
  const run = () => {
    // By slug, whatever the caller called it: a cascade looks its records up in the chain.
    const { slug } = coll(a.collection);
    return guardLoop(`${slug}.delete:${a.id}`, true, () => removeRecord(a));
  };
  return traceRecord("delete", a.collection, a.id, run);
}

async function removeRecord(a: Omit<WriteArgs, "data"> & { id: string }): Promise<void> {
  const c = coll(a.collection);
  writable(c);
  const req = a.req;
  return await writeTx(req.db, async () => {
    const doc = await guarded(req, c, "delete", a.id, a.overrideAccess);
    const before = c.hooks?.beforeDelete ?? [];
    await traceHook(c, "beforeDelete", before.length, async () => {
      for (const h of before) await h({ req, collection: c, id: a.id, doc });
    });
    const announce = await notifyDeleting({ db: req.db, collection: c, id: a.id, action: "delete" });
    await cascade(req, c, a.id);
    try {
      sql.remove(req.db, c, a.id);
    } catch (e) {
      // Something the collections do not declare still points here: a table of the consumer's own, a hook's new row.
      if (e instanceof Error && e.message.includes("FOREIGN KEY")) throw stillReferenced();
      throw e;
    }
    announce();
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

/** PB's 400 for a delete a required relation refuses. */
const stillReferenced = () =>
  badRequest("Failed to delete record. Make sure that the record is not part of a required relation reference.");

type RelationField = Extract<Field, { type: "relationship" }>;

/** Every stored relation pointing at c, in PB's order: by collection name, then as declared. */
function relationsTo(c: CollectionConfig): { from: CollectionConfig; field: RelationField }[] {
  return deps.collections().filter((x) => !x.view).sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0)
    .flatMap((from) =>
      from.fields.filter((f): f is RelationField => f.type === "relationship" && f.relationTo === c.slug && !f.virtual)
        .map((field) => ({ from, field }))
    );
}

/**
 * PB cascadeRecordDelete: takes the id out of every relation that holds it, as the system and without validation
 * (another relation of that record may point at something already deleted), with hooks and realtime. A relation left
 * empty deletes its record under cascadeDelete, and refuses the delete when required. PB drops the row first; here it
 * goes last, because its foreign keys are checked at once.
 */
async function cascade(req: Req, c: CollectionConfig, id: string): Promise<void> {
  // A write of its own to those records' hooks, as one made through the store.
  const system = (): Req => ({ ...req, user: null, isSuperuser: false, context: {} });
  for (const { from, field } of relationsTo(c)) {
    for (const holder of sql.idsHolding(req.db, from, field, id)) {
      if (from.slug === c.slug && holder === id) continue;
      if (insideWrite(`${from.slug}.delete:${holder}`)) {
        // Going away too, further out in this delete (A <-> B): only its foreign key has to let go.
        if (!isMany(field)) sql.update(req.db, from, holder, { [field.name]: "" });
        continue;
      }
      // Read now, not with the list: a hook of an earlier one may have changed or deleted it.
      const doc = sql.findOne(req.db, from, holder);
      const held = asList(field, doc?.[field.name]);
      const left = held.filter((x) => x !== id);
      if (!doc || left.length === held.length) continue;
      if (field.cascadeDelete && !left.length) {
        const gone = { collection: from.slug, req: system(), id: holder, overrideAccess: true };
        const run = () => guardLoop(`${from.slug}.delete:${holder}`, true, () => removeRecord(gone), true);
        await traceRecord("delete", from.slug, holder, run);
        continue;
      }
      if (field.required && !left.length) throw stillReferenced();
      const data = { [field.name]: isMany(field) ? left : "" };
      const clear = () => writeTx(req.db, () => save(system(), from, data, () => holder, doc, false));
      const run = () => guardLoop(`${from.slug}.update:${holder}`, true, clear, true);
      await traceRecord("update", from.slug, holder, run);
    }
  }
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
