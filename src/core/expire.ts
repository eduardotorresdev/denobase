import type { CollectionConfig, ExpireConfig, IndexConfig, Where } from "./types.ts";
import { queryableField, whereToSql } from "../query/where.ts";

/** `expire` of a collection: its checks at definition time, its duration and its index. */

const UNIT_MS: Record<string, number> = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000 };

/** "30d" in ms; undefined when it is not a whole number of a known unit. */
export function durationMs(after: unknown): number | undefined {
  const m = /^(\d{1,6})([mhdw])$/.exec(String(after));
  return m ? Number(m[1]) * UNIT_MS[m[2]] : undefined;
}

/** Refuses an `expire` that would never run, or would delete what nobody asked for. */
export function assertExpire(c: CollectionConfig): void {
  if (!c.expire) return;
  const { field, after, where } = c.expire;
  const refuse = (why: string): never => {
    throw new Error(`collection "${c.slug}": invalid expire: ${why}`);
  };
  if (c.view) refuse("a view has no records of its own to delete");
  if (queryableField(c, field)?.type !== "date") refuse(`"${field}" is not a visible, stored date field`);
  const ms = durationMs(after);
  if (ms === undefined) refuse(`after must be a whole number of m, h, d or w ("30d"), got ${JSON.stringify(after)}`);
  if (ms === 0 && (field === "created" || field === "updated")) refuse(`after "${after}" would delete every record`);
  if (where !== undefined) {
    try {
      checkWhere(c, where);
    } catch (e) {
      refuse(`where: ${(e as Error).message}`);
    }
  }
}

/**
 * Compiles the where as far as the collection alone allows: a relation path ends in a collection that may not be
 * registered yet, so only its first field is checked. The compiler skips an undefined value, which here would widen
 * what gets deleted: refused.
 */
function checkWhere(c: CollectionConfig, where: Where): void {
  for (const [key, cond] of Object.entries(where)) {
    if ((key === "and" || key === "or") && Array.isArray(cond)) {
      for (const w of cond) checkWhere(c, w);
      continue;
    }
    const values = Object.values(cond ?? {});
    if (!values.length || values.includes(undefined)) throw new Error(`"${key}" has no value to compare with`);
    const [head, ...rest] = key.split(".");
    if (!rest.length) whereToSql(c, { [key]: cond }, []);
    else if (queryableField(c, head)?.type !== "relationship") throw new Error(`"${head}" is not a relation`);
  }
}

/**
 * The index the cleanup finds expired records by, unless one the collection declares already starts with the field.
 * It is part of the snapshot, so an existing database gets it from the next migration.
 */
export function expireIndex(c: CollectionConfig): IndexConfig[] {
  const field = c.expire?.field;
  if (!field || c.fields.some((f) => f.name === field && f.unique)) return [];
  if (c.indexes?.some((i) => i.fields[0] === field && !i.where)) return [];
  return [{ name: `exp_${c.slug}_${field}`, fields: [field] }];
}

/** What a run deletes: the date is set (an empty one sorts before every cutoff), before the cutoff, and `where`. */
export function expiredWhere({ field, where }: ExpireConfig, cutoff: string): Where {
  const range: Where = { [field]: { greater_than: "", less_than: cutoff } };
  return where ? { and: [range, where] } : range;
}
