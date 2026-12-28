import type { CollectionConfig } from "../core/types.ts";
import { ApiError, badRequest, type ErrorData } from "../core/errors.ts";
import { isMany } from "../schema/mod.ts";
import { allFields } from "./fields.ts";
import { failed } from "./validate.ts";
import { backRelation } from "./relations.ts";
import { asList } from "./values.ts";

/**
 * Nested create (CollectionConfig.nestedCreate): `items_via_order: [...]` in a create body, the name the expand of the
 * same back relation has. A key that names no back relation, or a field of its own, is what it always was.
 */

type Data = Record<string, unknown>;

/** Records per request, whatever their depth, when the collection sets no `max`. */
const DEFAULT_MAX = 100;

export interface Children {
  /** `<collection>_via_<field>`. */
  key: string;
  from: CollectionConfig;
  items: Data[];
  /** The item as the child's create takes it: pointing at its parent, whatever the client said. */
  link(item: Data, parentId: string): Data;
}

const isObject = (v: unknown): v is Data => !!v && typeof v === "object" && !Array.isArray(v);

/** Every back relation named in data; items is undefined when what came is not a list of records. */
function named(c: CollectionConfig, data: Data): (Omit<Children, "items"> & { items?: Data[] })[] {
  if (!c.nestedCreate) return [];
  const own = new Set(allFields(c).map((f) => f.name));
  return Object.entries(data).flatMap(([key, value]) => {
    const back = own.has(key) || value === undefined || value === null ? null : backRelation(c, key);
    if (!back) return [];
    const { from, field, unique } = back;
    // Under a unique relation the expand is one object, and so may this be.
    const list = unique && isObject(value) ? [value] : value;
    return [{
      key,
      from,
      items: Array.isArray(list) && list.every(isObject) ? list : undefined,
      link: (item, id) => ({
        ...item,
        [field.name]: isMany(field) ? [...new Set([...asList(field, item[field.name]), id])] : id,
      }),
    }];
  });
}

/** The records of data at every depth. */
function count(c: CollectionConfig, data: Data): number {
  let n = 0;
  for (const { from, items = [] } of named(c, data)) for (const item of items) n += 1 + count(from, item);
  return n;
}

/** The children a create body brings, in the order sent; 400 for a wrong shape or too many of them. */
export function childrenOf(c: CollectionConfig, data: Data): Children[] {
  const all = named(c, data);
  if (!all.length) return [];
  const errs: ErrorData = {};
  for (const { key, items } of all) {
    if (!items) errs[key] = { code: "validation_invalid_value", message: "Must be a list of records." };
  }
  const max = typeof c.nestedCreate === "object" ? c.nestedCreate.max : DEFAULT_MAX;
  if (count(c, data) > max) {
    errs[all[0].key] ??= {
      code: "validation_length_too_long",
      message: `At most ${max} nested records per request.`,
    };
  }
  if (Object.keys(errs).length) throw failed("create", errs);
  return all as Children[];
}

/** The expand that brings back what was sent, each level under its name. */
export function childPaths(c: CollectionConfig, data: Data): string[] {
  return named(c, data).flatMap(({ key, from, items = [] }) => [
    key,
    ...new Set(items.flatMap((item) => childPaths(from, item)).map((p) => `${key}.${p}`)),
  ]);
}

/** The parent's 400 for a child that failed: its error under data.<key>.<index>, field by field when it has fields. */
export function childFailed(key: string, index: number, e: unknown): unknown {
  if (!(e instanceof ApiError)) return e;
  const own = Object.keys(e.data).length
    ? e.toJSON().data
    : { code: e.code ?? "nested_create_failed", message: e.message };
  return badRequest("Failed to create record.", { [key]: { [index]: own } } as unknown as ErrorData);
}
