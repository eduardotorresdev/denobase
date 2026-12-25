import type { DatabaseSync } from "node:sqlite";

/** A WAL above this is reset by the off-hours TRUNCATE (it otherwise keeps its high-water size on disk). */
export const WAL_TRUNCATE_BYTES = 16 * 1024 * 1024;

export function walBytes(path: string): number {
  try {
    return Deno.statSync(`${path}-wal`).size;
  } catch {
    return 0;
  }
}

/** Copies the WAL of each [connection, file] back into its db; `truncate` also resets the large ones. */
export function checkpoint(dbs: [DatabaseSync, string][], truncate: boolean): void {
  // PASSIVE never waits on a reader or writer: it copies what it can, and the next write restarts the WAL from the
  // top once every frame is in the db, so the file stops growing.
  for (const [db] of dbs) db.exec("PRAGMA wal_checkpoint(PASSIVE);");
  // TRUNCATE waits for readers and writers (busy_timeout), so it only runs off-hours, and only on a large WAL.
  if (!truncate) return;
  for (const [db, path] of dbs) if (walBytes(path) > WAL_TRUNCATE_BYTES) db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
}
