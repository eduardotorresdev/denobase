import type { CollectionConfig } from "../core/types.ts";
import type { ErrorData } from "../core/errors.ts";
import { collectionToTable } from "../schema/mod.ts";
import { failed } from "./validate.ts";

/**
 * Runs the write of one row. A unique index that refuses it answers PB's 400 (NormalizeUniqueIndexError): the checks
 * before the write cover single fields, not an id taken meanwhile nor an index over several fields.
 */
export function uniqueAsPb<T>(c: CollectionConfig, op: "create" | "update", write: () => T): T {
  try {
    return write();
  } catch (e) {
    const failure = /UNIQUE constraint failed: (.+)/.exec((e as Error)?.message ?? "")?.[1] ?? "";
    // An index with an expression in it (the email of auth collections) is told by its name, not by its columns.
    const index = /^index '(.+)'$/.exec(failure)?.[1];
    const columns = index
      ? collectionToTable(c).indexes.find((i) => i.name === index)?.columns.map((x) => `${c.slug}.${x}`) ?? []
      : failure.split(", ");
    const errs: ErrorData = {};
    for (const col of columns) {
      if (!col.startsWith(`${c.slug}.`)) continue;
      errs[col.slice(c.slug.length + 1)] = { code: "validation_not_unique", message: "Value must be unique." };
    }
    throw Object.keys(errs).length ? failed(op, errs) : e;
  }
}
