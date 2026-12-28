import type { CollectionConfig } from "../core/types.ts";
import type { ErrorData } from "../core/errors.ts";
import { failed } from "./validate.ts";

/**
 * Runs the write of one row. A unique index that refuses it answers PB's 400 (NormalizeUniqueIndexError): the checks
 * before the write cover single fields, not an id taken meanwhile nor an index over several fields.
 */
export function uniqueAsPb<T>(c: CollectionConfig, op: "create" | "update", write: () => T): T {
  try {
    return write();
  } catch (e) {
    const columns = /UNIQUE constraint failed: (.+)/.exec((e as Error)?.message ?? "")?.[1].split(", ") ?? [];
    const errs: ErrorData = {};
    for (const col of columns) {
      if (!col.startsWith(`${c.slug}.`)) continue;
      errs[col.slice(c.slug.length + 1)] = { code: "validation_not_unique", message: "Value must be unique." };
    }
    throw Object.keys(errs).length ? failed(op, errs) : e;
  }
}
