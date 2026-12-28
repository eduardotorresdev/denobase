import type { CollectionConfig } from "../core/types.ts";
import { badRequest } from "../core/errors.ts";
import { orderByToSql, parseSort } from "../store/query.ts";

/** PB sort ("-created,titulo") to "ORDER BY ..." ("" when empty); unknown fields -> ApiError 400. */
export function sortToSql(c: CollectionConfig, sort: string): string {
  return orderByToSql(c, parseSort(sort));
}

/** Expand tree from PB `expand=cargo,a.b`; depth capped at 6 like PB. */
export type ExpandTree = { [rel: string]: ExpandTree };
export function parseExpand(expand: string): ExpandTree {
  const tree: ExpandTree = {};
  for (const raw of expand.split(",")) {
    const path = raw.trim();
    if (!path) continue;
    const segs = path.split(".");
    if (segs.length > 6) throw badRequest("Expand is too deep.");
    let node = tree;
    for (const s of segs) {
      if (!s) throw badRequest(`Invalid expand "${path}".`);
      node = node[s] ??= {};
    }
  }
  return tree;
}
