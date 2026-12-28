import type { CollectionConfig, Field } from "../core/types.ts";
import { badRequest } from "../core/errors.ts";
import { parsePbSort } from "../query/mod.ts";
import { isMany } from "../schema/mod.ts";
import { type AggregateFields, type AggregateQuery, type AggregateRow, AGGREGATES } from "../store/query.ts";
import * as sql from "../store/sqlite.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { bypass } from "./access.ts";
import type { FindArgs } from "./args.ts";
import { allFields, SECRET_FIELDS } from "./fields.ts";
import { listScope } from "./read.ts";

/** Totals and counts per group over the rows a list would show the reader. */

export type AggregateArgs =
  & Pick<FindArgs, "collection" | "req" | "overrideAccess" | "requestInfo">
  & AggregateQuery;

/** Groups in one answer, as records in one page. */
const MAX_GROUPS = 1000;

export function aggregate(a: AggregateArgs): Promise<AggregateRow[]> {
  return traced(
    `record.aggregate ${a.collection}`,
    { attributes: { "denobase.collection": a.collection } },
    () => run(a),
  );
}

async function run(a: AggregateArgs): Promise<AggregateRow[]> {
  const { c, where, pb } = await listScope({ ...a, sort: undefined }); // its sort is over the answer, not the records
  const all = bypass(a.req, a.overrideAccess);
  const names = (list: readonly string[] | undefined) => [...new Set(list)];
  const fields = Object.fromEntries(
    AGGREGATES.map((fn) => [fn, names(a[fn]).map((n) => aggregated(c, n, all, fn === "sum" || fn === "avg"))]),
  ) as AggregateFields;
  const groupBy = names(a.groupBy).map((n) => aggregated(c, n, all, false));
  const taken = groupBy.find((f) => f.name === "count" || AGGREGATES.some((fn) => fn === f.name));
  if (taken) throw badRequest(`Cannot group by "${taken.name}": the answer uses that name.`);

  const known = new Set([
    "count",
    ...groupBy.map((f) => f.name),
    ...AGGREGATES.flatMap((fn) => fields[fn].map((f) => `${fn}.${f.name}`)),
  ]);
  const orderBy = a.sort ? parsePbSort(a.sort) : [];
  for (const s of orderBy) if (!known.has(s.name)) throw badRequest(`Invalid aggregate sort "${s.name}".`);
  // Ties, and an answer with no sort, come in the order of the groups.
  for (const { name } of groupBy) {
    if (!orderBy.some((s) => s.name === name)) orderBy.push({ name, direction: "ASC" });
  }

  const limit = a.limit === undefined ? undefined : Math.min(Math.max(1, Math.trunc(a.limit)), MAX_GROUPS);
  const rows = await sql.aggregate(
    a.req.db,
    c,
    { groupBy, fields, orderBy, limit: limit ?? MAX_GROUPS + 1 },
    where,
    pb,
  );
  // Totals with groups missing look right and are wrong: only a caller that set a limit gets a part.
  if (rows.length > MAX_GROUPS) {
    throw badRequest(`The result has more than ${MAX_GROUPS} groups: narrow the filter or send a limit.`);
  }
  return rows;
}

/**
 * The field called name, when this reader may have its values added up. What a list hides or changes per record (a
 * hidden field, a read rule or hook of the field, an auth record's email) would come out of the totals.
 */
function aggregated(c: CollectionConfig, name: string, all: boolean, numeric: boolean): Field {
  const f = systemField(c, name) ?? allFields(c).find((x) => x.name === name);
  const perRecord = f && (f.hidden || f.access?.read || f.hooks?.afterRead?.length || (c.auth && name === "email"));
  if (!f || f.virtual || SECRET_FIELDS.has(name) || (!all && perRecord)) {
    throw badRequest(`Invalid aggregate field "${name}".`);
  }
  if (numeric && f.type !== "number") throw badRequest(`"${name}" is not a number field.`);
  if (isMany(f) || f.type === "json") throw badRequest(`"${name}" does not hold a single value.`);
  return f;
}

/** id, created and updated are in no config; a view has only the dates it selects. */
function systemField(c: CollectionConfig, name: string): Field | undefined {
  if (name === "id") return { name, type: "text" };
  if (name !== "created" && name !== "updated") return undefined;
  const has = !c.view || name in c.view.select || !!c.view.fields?.some((f) => f.name === name);
  return has ? { name, type: "date" } : undefined;
}
