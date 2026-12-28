import { type CollectionShape, quoteIdent, tableName } from "./mod.ts";

/**
 * The text search index of a collection's `searchable` fields: an FTS5 trigram table kept in step by triggers. It only
 * says which rows MAY contain a term; the query still compares each of them, so the index may name too many rows but
 * never too few.
 *
 * What a `~` compares is folded by fold(), a JS function that exists only on connections that registered it. A trigger
 * calling it would break every write from any other connection (the sqlite3 shell, a script), so the triggers are plain
 * SQL: FTS5's own folding equals fold()'s for the characters of FOLDS_ALIKE, and a value with any other one is indexed
 * as MARK, which every search also asks for.
 */

/** Code point ranges where the trigram tokenizer and fold() turn one character into the same one character. */
const FOLDS_ALIKE: [number, number][] = [
  [0x1, 0xb4], // ASCII and Latin-1, up to the micro sign
  [0xb6, 0x17e], // Latin-1 and Latin Extended-A, up to the long s
  [0x2002, 0x20cf], // punctuation, currency
  [0x2100, 0x2199], // letterlike, numbers, arrows
  [0x232b, 0x27ff], // symbols and dingbats
  [0x1f000, 0x1fbfe], // emoji
];
/** What an unsafe value is indexed as: private use characters, one trigram. */
export const MARK = "\ue000\ue000\ue000";

const OPTIONS = "content='', contentless_delete=1, detail=none, tokenize='trigram remove_diacritics 1')";
const UNSAFE = `'*[^' || char(${FOLDS_ALIKE.map(([a, b]) => `${a}, 45, ${b}`).join(", ")}) || ']*'`;

/** The searchable stored fields, by name: a snapshot and the config may declare them in another order. */
export function searchFields(c: CollectionShape & { view?: unknown }): string[] {
  if (c.view) return [];
  return c.fields.filter((f) => "searchable" in f && f.searchable && !f.virtual).map((f) => f.name).sort();
}

export interface SearchIndex {
  table: string;
  /** Every object of the index, by name, with the SQL SQLite keeps for it: how a stale one is told apart. */
  objects: Record<string, string>;
  /** Indexes the rows the table already has. */
  fill: string;
}

/** Name of the index table. The suffix keeps FTS5's own `<name>_data`, `_idx`... from meeting another index's name. */
export const searchTable = (slug: string): string => `_${tableName(slug)}_fts`;

/** Whether a table of the database is one of these indexes, from its name and SQL. */
export const isSearchTable = (name: string, sql: string): boolean =>
  name.startsWith("_") && name.endsWith("_fts") && sql.startsWith("CREATE VIRTUAL TABLE") && sql.endsWith(OPTIONS);

export const searchTriggers = (table: string): string[] => ["ai", "au", "ad"].map((x) => `${table}_${x}`);

export function searchIndex(slug: string, fields: string[]): SearchIndex {
  const name = searchTable(slug), t = quoteIdent(name), on = quoteIdent(tableName(slug));
  const [ai, au, ad] = searchTriggers(name);
  const cols = fields.map(quoteIdent);
  const values = (row: string) =>
    cols.map((c) => `CASE WHEN ${row}${c} GLOB ${UNSAFE} THEN '${MARK}' ELSE ${row}${c} END`).join(", ");
  const put = `INSERT OR REPLACE INTO ${t}(rowid, ${cols.join(", ")})`;
  const trigger = (n: string, event: string, body: string) =>
    `CREATE TRIGGER ${quoteIdent(n)} AFTER ${event} ON ${on} BEGIN ${body}; END`;
  return {
    table: name,
    objects: {
      [name]: `CREATE VIRTUAL TABLE ${t} USING fts5(${cols.join(", ")}, ${OPTIONS}`,
      [ai]: trigger(ai, "INSERT", `${put} VALUES (new.rowid, ${values("new.")})`),
      [au]: trigger(au, `UPDATE OF ${cols.join(", ")}`, `${put} VALUES (new.rowid, ${values("new.")})`),
      [ad]: trigger(ad, "DELETE", `DELETE FROM ${t} WHERE rowid = old.rowid`),
    },
    fill: `${put} SELECT rowid, ${values("")} FROM ${on}`,
  };
}
