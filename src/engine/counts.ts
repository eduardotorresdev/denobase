import { type CollectionConfig, type Doc, LOCKED, type Req } from "../core/types.ts";
import { badRequest } from "../core/errors.ts";
import * as sql from "../store/sqlite.ts";
import { access, bypass, NOTHING } from "./access.ts";
import { allFields } from "./fields.ts";
import { backRelation } from "./relations.ts";

/** `?count=orders_via_customer,...`: how many records point at each one of a page, beside each item. */

/** Puts the counts of the record with this id on its output object. */
export type AddCounts = (out: Doc, id: string) => void;

/**
 * One grouped statement per relation for the whole page. The number is the totalItems a list of the related collection
 * filtered by the record would answer this reader: its list rule applies inside the count. A rule that rejects counts
 * 0; a nil rule leaves the relation out, as in expand.
 */
export async function planCounts(
  req: Req,
  c: CollectionConfig,
  ids: readonly string[],
  names: string,
  override?: boolean,
): Promise<AddCounts> {
  const all = bypass(req, override);
  const counts: [string, Map<string, number>][] = [];
  for (const name of [...new Set(names.split(",").map((s) => s.trim()).filter(Boolean))].sort()) {
    const back = backRelation(c, name);
    // A relation the reader may not see is as unknown to them as one that does not exist.
    if (!back || back.field.virtual || (!all && (back.field.hidden || back.field.access?.read))) {
      throw badRequest(`Invalid count relation "${name}".`);
    }
    const rule = all || await access(back.from, "read", { req, user: req.user });
    if (rule === LOCKED) continue;
    const where = rule === true ? undefined : rule || NOTHING;
    counts.push([name, ids.length ? sql.countPointingAt(req.db, back.from, back.field, ids, where) : new Map()]);
  }
  const declared = allFields(c).some((f) => f.name === "count");
  return (out, id) => {
    // A field of the collection keeps its name (a hook's own key too); no field can be called "@count".
    out[declared || "count" in out ? "@count" : "count"] = Object.fromEntries(
      counts.map(([name, n]) => [name, n.get(id) ?? 0]),
    );
  };
}
