import type { CollectionConfig, Doc, Field } from "../core/types.ts";
import { ApiError, badRequest, type FieldError } from "../core/errors.ts";
import { collectionToTable } from "../schema/mod.ts";
import * as sql from "../store/sqlite.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { bypass, coll, reach, writable } from "./access.ts";
import type { UpsertArgs } from "./args.ts";
import { allFields } from "./fields.ts";
import { guardLoop } from "./hooks.ts";
import { known } from "./input.ts";
import { childrenOf } from "./nested.ts";
import { present } from "./present.ts";
import { slowKeys, type Staged, stagedTx } from "./stage.ts";
import { failed } from "./validate.ts";
import { applyUpdate, insertAndPresent, planCreate, planUpdate, traceRecord } from "./write.ts";

const refuse = (field: string, code: string, message: string) =>
  badRequest("Failed to upsert record.", { [field]: { code, message } satisfies FieldError });

const ID: Field = { name: "id", type: "text" };

/** The field that finds the record: the id, or one no two records can share. A hidden one does not say it exists. */
function keyField(c: CollectionConfig, a: UpsertArgs): Field {
  if (!a.by) throw refuse("by", "validation_required", "Cannot be blank.");
  if (a.by === "id") return ID;
  const f = allFields(c).find((x) => x.name === a.by);
  const unique = collectionToTable(c).indexes.some((i) =>
    i.unique && !i.where && i.columns.length === 1 && i.columns[0] === a.by
  );
  if (f && unique && (!f.hidden || bypass(a.req, a.overrideAccess))) return f;
  throw refuse("by", "validation_invalid_value", "Must be a field with a unique index of its own.");
}

/**
 * Creates the record or updates the one that holds data's value of `by`, deciding and writing in one transaction. The
 * rules, hooks and errors are those of the create or the update it turns out to be. A record the caller may not update
 * is treated as the create it looks like from outside: what a POST answers, so this tells no more than a POST does.
 */
export function upsert(a: UpsertArgs): Promise<Doc> {
  return traced(`record.upsert ${a.collection}`, { attributes: { "denobase.collection": a.collection } }, async () => {
    const c = coll(a.collection);
    writable(c);
    const { req } = a;
    const key = keyField(c, a);
    const value = a.data[key.name];
    if (value === undefined || value === null || value === "") {
      throw refuse(key.name, "validation_required", "Cannot be blank.");
    }
    if (typeof value !== "string" && typeof value !== "number") {
      throw refuse(key.name, "validation_invalid_value", "Must be a single value.");
    }
    // The update could not take them, and dropping them in silence would lose data.
    const [nested] = childrenOf(c, a.data);
    if (nested) throw refuse(nested.key, "validation_invalid_value", "Nested records are only accepted by a create.");

    const holder = () => sql.idBy(req.db, c, key, value);
    const read = async (id: string | undefined): Promise<Doc | null> => {
      const doc = id === undefined ? null : await reach(req, c, "update", id, a.overrideAccess, known(c, a.data));
      return typeof doc === "object" ? doc : null;
    };
    const plan = async (s: Staged) => {
      const found = await read(holder());
      return found ? await planUpdate(c, { ...a, id: found.id }, found, s) : await planCreate(c, a, s);
    };
    return await stagedTx(req, slowKeys(c, a.data).length ? plan : undefined, async (s) => {
      const id = holder();
      const found = await read(id);
      if (found) {
        const args = { ...a, id: found.id };
        const update = async () => present(c, await applyUpdate(c, req, args, found, s), a);
        return await traceRecord(
          "update",
          c.slug,
          found.id,
          () => guardLoop(`${c.slug}.update:${found.id}`, true, update),
        );
      }
      const create = () => guardLoop(`${c.slug}.create`, false, () => insertAndPresent(c, a, s));
      try {
        return await traceRecord("create", c.slug, undefined, create);
      } catch (e) {
        // Taken by a record out of the caller's reach. The field's own `unique` is checked before the insert; an index
        // declared apart from the field only speaks from the database.
        if (id === undefined || e instanceof ApiError || !String(e).includes("UNIQUE constraint failed")) throw e;
        throw failed("create", { [key.name]: { code: "validation_not_unique", message: "Value must be unique." } });
      }
    });
  });
}
