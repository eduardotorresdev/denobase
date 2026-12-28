import type { CollectionConfig, Doc, Field, Req } from "../core/types.ts";
import { ApiError } from "../core/errors.ts";
import { collectionId, getCollection } from "../core/registry.ts";
import { allFields, SECRET_FIELDS } from "./fields.ts";
import { bypass } from "./access.ts";
import type { FindArgs } from "./args.ts";
import { findById, findByIds } from "./read.ts";
import { collectionToTable, isMany } from "../schema/mod.ts";
import * as sql from "../store/sqlite.ts";
import { currentSpan } from "../telemetry/context.ts";
import { failSpan } from "../telemetry/tracer.ts";
import { type FieldsTree, parsePick, pickFields } from "./pick.ts";

/** The read pipeline a record goes through before leaving: hooks, field access, hidden/email strip, expand, fields. */

/** What every read and write takes about the record it gives back. */
export type PresentArgs = Pick<FindArgs, "req" | "overrideAccess" | "showHidden" | "expand" | "fields">;

/** One record through the read pipeline. */
export async function present(c: CollectionConfig, raw: Doc, opts: PresentArgs): Promise<Doc> {
  return (await presentMany(c, [raw], opts))[0];
}

/** beforeRead, field afterRead (fills virtuals), afterRead. raw is never mutated: without hooks it is the answer. */
async function readHooks(req: Req, c: CollectionConfig, raw: Doc): Promise<Doc> {
  const before = c.hooks?.beforeRead;
  const after = c.hooks?.afterRead;
  const fields = allFields(c);
  if (
    !before?.length && !after?.length && !fields.some((f) => f.hooks?.afterRead?.length)
  ) return raw;
  let doc: Doc = { ...raw };
  for (const h of before ?? []) doc = (await h({ req, collection: c, doc })) ?? doc;
  for (const f of fields) {
    for (const h of f.hooks?.afterRead ?? []) {
      doc[f.name] = await h({ req, value: doc[f.name], data: doc, originalDoc: raw, operation: "read" });
    }
  }
  for (const h of after ?? []) doc = (await h({ req, collection: c, doc })) ?? doc;
  return doc;
}

/** Field read access and hidden/email strip on the docs the hooks left, then the one sorted output object. */
async function finish(
  c: CollectionConfig,
  doc: Doc,
  opts: PresentArgs,
  { plan, fields }: { plan: ExpandStep[]; fields?: FieldsTree },
): Promise<Doc> {
  const { req } = opts;
  const checkAccess = !bypass(req, opts.overrideAccess);
  let dropped: string[] | undefined;
  const seen = checkAccess && allFields(c).some((f) => f.access?.read) ? { ...doc } : doc;
  for (const f of allFields(c)) {
    const gone = isHidden(req, f) && !opts.showHidden
      ? true
      : f.access?.read && checkAccess && !(await f.access.read({ req, user: req.user, id: seen.id, doc: seen }));
    if (!gone) continue;
    (dropped ??= []).push(f.name);
    // The next field's rule does not see a field already stripped.
    if (seen !== doc) delete seen[f.name];
  }
  if (c.auth && !opts.showHidden) {
    const visibility = dropped?.includes("emailVisibility") ? undefined : doc.emailVisibility;
    if (!(await emailVisible(req, c, doc.id, visibility))) (dropped ??= []).push("email");
  }
  const out = sortedRecord(c, doc, dropped);
  if (plan.length) await expandDoc(out, plan);
  // expand (asked for or set by a hook) and fields reshape the record: re-sort, as PB serializes maps.
  return opts.expand || fields || "expand" in out ? sortKeys(fields ? pickFields(out, fields) : out) : out;
}

/** present() over a page. Its expands cost one read per relation of the tree, however many records the page holds. */
export async function presentMany(c: CollectionConfig, raws: readonly Doc[], opts: PresentArgs): Promise<Doc[]> {
  const { req } = opts;
  // Before the records: a bad modifier is a 400 on an empty page too.
  const fields = opts.fields ? parsePick(opts.fields) : undefined;
  const plan = raws.length && opts.expand ? await planExpand(req, c, raws, opts.expand) : [];
  const out: Doc[] = [];
  for (const raw of raws) out.push(await finish(c, await readHooks(req, c, raw), opts, { plan, fields }));
  return out;
}

/** PB unhides hidden fields for superusers, except the password and tokenKey it never exports. */
function isHidden(req: Req, f: Field): boolean {
  return !!f.hidden && (SECRET_FIELDS.has(f.name) || !req.isSuperuser);
}

/** PB autoResolveRecordsFlags: email shows to superusers, the owner, managers, or when emailVisibility is set. */
async function emailVisible(req: Req, c: CollectionConfig, id: string, visibility: unknown): Promise<boolean> {
  if (req.isSuperuser || visibility === true) return true;
  if (req.user?.collection === c.slug && req.user.id === id) return true;
  const fn = typeof c.auth === "object" ? c.auth.manage : undefined;
  return !!fn && (await fn({ req, user: req.user, id })) === true;
}

/**
 * The record as PB serializes it: doc's keys minus dropped, plus collectionId and collectionName, in sorted order.
 * Records of one collection share their key list, so the sorted shape is compiled once per key list into an object
 * literal (one allocation, one V8 shape); the last list is checked first, then a few others hooks may produce.
 */
function sortedRecord(c: CollectionConfig, doc: Doc, dropped: string[] | undefined): Doc {
  const keys = Object.keys(doc);
  const drop = dropped?.join("\0") ?? "";
  let shapes = recordShapes.get(c);
  if (!shapes) recordShapes.set(c, shapes = { last: undefined, bySignature: new Map() });
  let shape = shapes.last;
  if (!shape || shape.drop !== drop || !sameKeys(shape.keys, keys)) {
    const signature = `${drop}\u0001${keys.join("\0")}`;
    shape = shapes.bySignature.get(signature) ?? compileShape(keys, dropped);
    if (shapes.bySignature.size < MAX_SHAPES) shapes.bySignature.set(signature, shape);
    shape.drop = drop;
    shapes.last = shape;
  }
  return shape.build(doc, collectionId(c), c.slug);
}

interface Shape {
  keys: string[];
  drop: string;
  build: (doc: Doc, collectionId: string, collectionName: string) => Doc;
}

/** Past this many key lists per collection (hooks returning free-form docs) new ones compile without being kept. */
const MAX_SHAPES = 32;
const recordShapes = new WeakMap<CollectionConfig, { last: Shape | undefined; bySignature: Map<string, Shape> }>();

function compileShape(keys: string[], dropped: string[] | undefined): Shape {
  const set = new Set(keys);
  for (const k of dropped ?? []) set.delete(k);
  set.add("collectionId").add("collectionName");
  const sorted = [...set].sort();
  const value = (k: string) =>
    k === "collectionId" ? "id" : k === "collectionName" ? "name" : `doc[${JSON.stringify(k)}]`;
  // A literal "__proto__" key would set the prototype where assignment does too, but only for object values: keep
  // the old assignment loop for that one pathological key (an own __proto__ comes from JSON.parse in a hook).
  const build = sorted.includes("__proto__")
    ? (doc: Doc, id: string, name: string) => {
      const out: Record<string, unknown> = {};
      for (const k of sorted) out[k] = k === "collectionId" ? id : k === "collectionName" ? name : doc[k];
      return out as Doc;
    }
    : new Function(
      `return (doc, id, name) => ({ ${sorted.map((k) => `${JSON.stringify(k)}: ${value(k)}`).join(", ")} });`,
    )();
  return { keys, drop: "", build };
}

function sameKeys(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * PB serializes a record with its keys sorted; same for expand and each expanded record.
 * Field values (json included) keep their own order.
 */
function sortKeys(doc: Doc): Doc {
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(doc).sort()) out[k] = doc[k];
  const exp = out.expand as Record<string, unknown> | undefined;
  if (exp && typeof exp === "object") {
    const sorted: Record<string, unknown> = {};
    for (const k of Object.keys(exp).sort()) {
      const v = exp[k];
      sorted[k] = Array.isArray(v)
        ? v.map((d) => sortKeys(d as Doc))
        : v && typeof v === "object"
        ? sortKeys(v as Doc)
        : v;
    }
    out.expand = sorted;
  }
  return out as Doc;
}

/** PB maxNestedRels: what a path asks past this depth is ignored. */
const MAX_DEPTH = 6;

/** "a,a.b,c" as relation -> nested paths. */
function expandGroups(expand: string): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const path of expand.replaceAll(" ", "").split(",").map((s) => s.replace(/^\.+|\.+$/g, "")).filter(Boolean)) {
    const [head, ...rest] = path.split(".").slice(0, MAX_DEPTH);
    const list = groups.get(head) ?? [];
    if (rest.length) list.push(rest.join("."));
    groups.set(head, list);
  }
  return groups;
}

/** One relation of an expand over one page: which ids each record points at, and the records behind them. */
interface ExpandStep {
  name: string;
  /** A list in the answer, even of one. */
  many: boolean;
  ids(doc: Doc): readonly string[];
  record(id: string): Promise<Doc | null>;
}

/**
 * PB expand, planned per relation instead of per record: every step finds the ids of the whole page (in the records, or
 * in one statement for `<collection>_via_<field>`), then reads them together through the related collection's view
 * rule; the nested paths go down with that read. Denied or missing records, and names that are no relation, are omitted.
 */
async function planExpand(req: Req, c: CollectionConfig, raws: readonly Doc[], expand: string): Promise<ExpandStep[]> {
  const steps: ExpandStep[] = [];
  for (const [name, nested] of expandGroups(expand)) {
    const f = allFields(c).find((x) => x.name === name);
    const back = f ? null : backRelation(c, name);
    if (f?.type !== "relationship" && !back) continue;
    const collection = back ? back.from.slug : (f as RelationField).relationTo;
    const pointing = back && sql.idsPointingAt(req.db, back.from, back.field, raws.map((d) => d.id));
    // Hooks may replace a direct relation's ids, so they are taken from the record each time.
    const ids = pointing
      ? (d: Doc) => pointing.get(d.id) ?? []
      : (d: Doc) => ([d[name]].flat() as (string | null | undefined)[]).filter((x): x is string => !!x);
    const read = { collection, req, expand: nested.join(",") || undefined };
    const all = [...new Set(raws.flatMap(ids))];
    // One record that fails to read (a hook that throws) must cost only itself: leave them all to the read by id.
    const failed = expandFailure(c, name);
    const found = await findByIds({ ...read, ids: all }).catch(failed);
    const memo = new Map<string, Promise<Doc | null>>();
    if (found) { for (const id of all) memo.set(id, Promise.resolve(found.get(id) ?? null)); }
    const given = new Set<string>();
    steps.push({
      name,
      many: back ? !back.unique : isMany(f!),
      ids,
      record: async (id) => {
        const p = memo.getOrInsertComputed(id, () => findById({ ...read, id }).catch(failed));
        const again = given.has(id);
        given.add(id);
        const doc = await p;
        // Each item gets its own copy: a caller that edits one item's expand must not reach the others.
        return doc && again ? copy(doc) : doc;
      },
    });
  }
  return steps;
}

/**
 * What an expand does with a record it could not read: leaves it out, as PB does. A refusal (ApiError) is the answer;
 * anything else is a bug, a hook's as a rule, that would pass for missing access: it is reported, once per relation.
 */
function expandFailure(c: CollectionConfig, name: string): (e: unknown) => null {
  let reported = false;
  return (e) => {
    if (e instanceof ApiError || reported) return null;
    reported = true;
    console.error(`expand ${c.slug}.${name}: left out a record that failed to read:`, e);
    const span = currentSpan();
    if (span) failSpan(span, e);
    return null;
  };
}

/** A deep copy: records are mostly plain JSON, which structuredClone copies slower than SQLite reads it again. */
function copy<T>(v: T): T {
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(copy) as T;
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) return structuredClone(v);
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, copy(x)])) as T;
}

async function expandDoc(doc: Doc, plan: readonly ExpandStep[]): Promise<void> {
  const out: Record<string, unknown> = {};
  for (const step of plan) {
    const docs = (await Promise.all(step.ids(doc).map(step.record))).filter((d) => !!d);
    if (docs.length) out[step.name] = step.many ? docs : docs[0];
  }
  if (Object.keys(out).length) doc.expand = out;
}

type RelationField = Extract<Field, { type: "relationship" }>;

/** PB back-relation `<collection>_via_<field>`: null for an unknown collection or a field that does not point at c. */
function backRelation(
  c: CollectionConfig,
  name: string,
): { from: CollectionConfig; field: RelationField; unique: boolean } | null {
  const m = /^(\w+)_via_(\w+)$/.exec(name);
  if (!m) return null;
  let from: CollectionConfig;
  try {
    from = getCollection(m[1]);
  } catch {
    return null;
  }
  const field = allFields(from).find((x) => x.name === m[2]);
  if (field?.type !== "relationship" || field.relationTo !== c.slug) return null;
  // PB: under a unique index of that one column at most one record points here, and it comes as an object.
  const unique = collectionToTable(from).indexes.some((i) =>
    i.unique && i.columns.length === 1 && i.columns[0] === m[2]
  );
  return { from, field, unique };
}
