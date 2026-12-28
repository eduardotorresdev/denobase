import type { DatabaseSync } from "node:sqlite";
import type { CollectionConfig, Field } from "../core/types.ts";
import { foldText, prepared } from "../core/db.ts";
import { quoteIdent } from "../schema/mod.ts";
import { MARK, searchFields, searchIndex, searchTable } from "../schema/search.ts";

/**
 * How a contains match reaches a search index (src/schema/search.ts): the rows it may match, to be ANDed with the
 * comparison itself. Undefined when no index can narrow it.
 */
export type SearchNarrowing = (
  c: CollectionConfig,
  field: Field,
  pattern: string,
) => { table: string; match: string } | undefined;

/**
 * With this many candidate rows the index is left out: collecting them costs more than a scan that a page's LIMIT stops
 * early, and a count gains little.
 */
const MAX_CANDIDATES = 5_000;
/** More trigrams than this narrow nothing further. */
const MAX_TRIGRAMS = 32;

/**
 * The FTS5 query for the rows a LIKE pattern may match: every trigram of its literal ASCII stretches (any other
 * character may be folded differently there), or a value the index could not fold. Undefined with no such stretch of 3.
 */
export function trigramMatch(pattern: string): string | undefined {
  const grams = new Set<string>();
  let run = "";
  const end = () => {
    for (let i = 0; i + 3 <= run.length; i++) grams.add(run.slice(i, i + 3));
    run = "";
  };
  // Folded before the wildcards are read, as the comparison does.
  const chars = [...foldText(pattern)];
  for (let i = 0; i < chars.length; i++) {
    let ch: string | undefined = chars[i];
    if (ch === "%" || ch === "_") ch = undefined;
    else if (ch === "\\") ch = chars[++i];
    if (ch !== undefined && ch >= " " && ch <= "~") run += ch;
    else end();
  }
  end();
  if (!grams.size) return undefined;
  const quoted = [...grams].slice(0, MAX_TRIGRAMS).map((g) => `"${g.replaceAll('"', '""')}"`);
  return `(${quoted.join(" AND ")}) OR "${MARK}"`;
}

/** Whether db has c's index as this code writes it, by schema version: a migration may not have run yet. */
const known = new WeakMap<DatabaseSync, { version: number; ready: Map<string, boolean> }>();

function ready(db: DatabaseSync, c: CollectionConfig): boolean {
  const version = Number(prepared(db, "PRAGMA schema_version").get()!.schema_version);
  let k = known.get(db);
  if (k?.version !== version) known.set(db, k = { version, ready: new Map() });
  const fields = searchFields(c);
  const key = `${c.slug} ${fields.join()}`;
  let yes = k.ready.get(key);
  if (yes === undefined) {
    const stored = db.prepare(`SELECT sql FROM sqlite_master WHERE name = ?`);
    yes = fields.length > 0 &&
      Object.entries(searchIndex(c.slug, fields).objects).every(([name, sql]) => stored.get(name)?.sql === sql);
    k.ready.set(key, yes);
  }
  return yes;
}

/** The narrowing available on db: only for a searchable field whose index is there, and only when it leaves few rows. */
export function searchOf(db: DatabaseSync): SearchNarrowing {
  return (c, field, pattern) => {
    if (!("searchable" in field) || !field.searchable || c.view) return undefined;
    const match = trigramMatch(pattern);
    if (!match || !ready(db, c)) return undefined;
    const table = searchTable(c.slug);
    const t = quoteIdent(table);
    const { n } = prepared(
      db,
      `SELECT COUNT(*) AS n FROM (SELECT rowid FROM ${t} WHERE ${t} MATCH ? LIMIT ${MAX_CANDIDATES})`,
    ).get(match) as { n: number };
    return n < MAX_CANDIDATES ? { table, match } : undefined;
  };
}

/** The condition itself, for the row under alias; match is bound where `value` is. */
export function searchSql(alias: string, table: string, value: string): string {
  const t = quoteIdent(table);
  return `${alias}."_rowid_" IN (SELECT rowid FROM ${t} WHERE ${t} MATCH ${value})`;
}
