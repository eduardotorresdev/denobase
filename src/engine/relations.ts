import type { CollectionConfig, Field } from "../core/types.ts";
import { getCollection } from "../core/registry.ts";
import { collectionToTable } from "../schema/mod.ts";
import { allFields } from "./fields.ts";

export type RelationField = Extract<Field, { type: "relationship" }>;

/** PB back-relation `<collection>_via_<field>`: null for an unknown collection or a field that does not point at c. */
export function backRelation(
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
