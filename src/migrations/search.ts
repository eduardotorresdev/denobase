import type { DatabaseSync } from "node:sqlite";
import { txSync } from "../core/db.ts";
import { quoteIdent } from "../schema/mod.ts";
import { isSearchTable, searchFields, searchIndex, searchTriggers } from "../schema/search.ts";
import type { Snapshot } from "./types.ts";

/**
 * What leaves db with the search indexes the snapshot asks for, and no other; [] when it has them. `searchable` reaches
 * a snapshot through the ops, and the indexes follow from the snapshot, as views do: a table rebuilt, renamed or
 * dropped takes its triggers along, so whatever is not exactly as it should be is dropped, created and filled again.
 */
function statements(db: DatabaseSync, s: Snapshot): string[] {
  const have = new Map(
    (db.prepare(`SELECT name, sql FROM sqlite_master WHERE type IN ('table', 'trigger')`).all() as {
      name: string;
      sql: string | null;
    }[]).map((r) => [r.name, r.sql ?? ""]),
  );
  const out: string[] = [];
  const drop = (table: string) => {
    for (const t of searchTriggers(table)) if (have.has(t)) out.push(`DROP TRIGGER ${quoteIdent(t)}`);
    if (have.has(table)) out.push(`DROP TABLE ${quoteIdent(table)}`);
  };
  const wanted = Object.values(s).map((c) => ({ slug: c.slug, fields: searchFields(c) }))
    .filter((c) => c.fields.length > 0).map((c) => searchIndex(c.slug, c.fields));
  const names = new Set(wanted.map((i) => i.table));
  for (const [name, sql] of have) if (isSearchTable(name, sql) && !names.has(name)) drop(name);
  for (const index of wanted) {
    if (Object.entries(index.objects).every(([name, sql]) => have.get(name) === sql)) continue;
    drop(index.table);
    const [table, ...triggers] = Object.values(index.objects);
    out.push(table, index.fill, ...triggers);
  }
  return out;
}

/** Applies them, in one transaction that is only opened (and only waits for the write lock) when there is something. */
export function ensureSearchIndexes(db: DatabaseSync, s: Snapshot): void {
  if (!statements(db, s).length) return;
  // Read again under the lock: another process booting may have just done it.
  txSync(db, () => {
    for (const sql of statements(db, s)) db.exec(sql);
  });
}
