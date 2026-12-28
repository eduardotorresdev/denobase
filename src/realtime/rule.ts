import { type CollectionConfig, LOCKED, type Req, type Where, type WhereOp } from "../core/types.ts";
import { access } from "../engine/access.ts";
import { isMany } from "../schema/mod.ts";

/** A row as SQLite has it (selectRow): NULL is still null, and a value has the type it is stored with. */
type Row = Record<string, unknown>;

/**
 * Whether the read rule surely hides the stored row from req's user, without asking the database. false only means
 * "not sure": the real check is still the query.
 */
export async function ruledOut(req: Req, c: CollectionConfig, row: Row | undefined): Promise<boolean> {
  if (req.isSuperuser) return false;
  try {
    // Called as a list calls it, with no id: some rules answer differently for one record.
    const rule = await access(c, "read", { req, user: req.user });
    if (rule === LOCKED || rule === false) return true;
    return rule !== true && !!row && rejects(c, rule, row);
  } catch {
    return false;
  }
}

/**
 * Conditions are ANDed, so one that cannot hold decides; an `or` needs all of its own to fail. Only `equals` and `in`
 * with text values are judged: every other operator, type and relation path is left to the query.
 */
function rejects(c: CollectionConfig, where: Where, row: Row): boolean {
  return Object.entries(where).some(([key, cond]) => {
    if (key === "and" || key === "or") {
      if (!Array.isArray(cond) || !cond.length) return false;
      return key === "and" ? cond.some((w) => rejects(c, w, row)) : cond.every((w) => rejects(c, w, row));
    }
    if (!cond) return false;
    const { equals, in: list } = cond as WhereOp;
    const raw = row[key];
    // equals "" also finds the NULL of an empty relation.
    const no = (equals !== "" && differs(raw, equals)) || (Array.isArray(list) && list.every((v) => differs(raw, v)));
    // A list column is JSON text whose elements are compared, not the text.
    return no && !c.fields.some((f) => f.name === key && isMany(f));
  });
}

/** NULL equals nothing. A number is never judged: SQLite converts it to the column's type before comparing. */
function differs(raw: unknown, value: unknown): boolean {
  if (typeof value !== "string") return false;
  return raw === null || (typeof raw === "string" && raw !== value && loose(raw) !== loose(value));
}

/**
 * What two texts SQLite may call equal have in common: a table made by hand can have a NOCASE or RTRIM column, and a
 * text comes back from node:sqlite cut at a NUL and with lone surrogates replaced.
 */
const loose = (s: string) => s.toWellFormed().split("\0", 1)[0].trimEnd().toLowerCase();
