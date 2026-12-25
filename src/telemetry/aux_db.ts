/** What the tables of the auxiliary db (_logs, _spans, their rollups, _services) share. */
import type { DatabaseSync } from "node:sqlite";
import { badRequest } from "../core/errors.ts";
import type { CollectionConfig } from "../core/types.ts";
import { type CompiledQuery, compilePb, parsePbSort } from "../query/pbfilter.ts";

/** Runs fn in the transaction already open on db, or in one of its own, rolled back when fn throws. */
export function atomic(db: DatabaseSync, begin: "BEGIN" | "BEGIN IMMEDIATE", fn: () => void): void {
  if (db.isTransaction) return fn();
  db.exec(begin);
  try {
    fn();
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

/** A PB filter and sort over one of these tables, read as the collection c; whoever asks sees every field. */
export function compileOver(c: CollectionConfig, filter?: string, sort?: string, flatJsonKeys = false): CompiledQuery {
  try {
    return compilePb(c, { filter: filter || undefined, sort: sort ? parsePbSort(sort) : undefined }, {
      collections: [c],
      request: null,
      allowHidden: true,
      flatJsonKeys,
    });
  } catch {
    throw badRequest("Invalid filter format.");
  }
}

/** The page asked for: from 1, 30 rows unless said, never more than max. */
export function paging(q: { page?: number; perPage?: number }, max: number): { page: number; perPage: number } {
  return {
    page: q.page && q.page > 0 ? q.page : 1,
    perPage: Math.min(q.perPage && q.perPage > 0 ? q.perPage : 30, max),
  };
}
