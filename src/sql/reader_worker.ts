import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { ensureMathFunctions, prepared, tuneConnection } from "../core/db.ts";
import type { ReadRequest, ReadResponse } from "./reader.ts";

/** One read-only connection per db file, kept with its prepared statements while the thread lives. */
const connections = new Map<string, DatabaseSync>();

function connection(path: string): DatabaseSync {
  let db = connections.get(path);
  if (!db) {
    db = new DatabaseSync(path, { readOnly: true });
    tuneConnection(db, { file: true, readOnly: true });
    ensureMathFunctions(db);
    connections.set(path, db);
  }
  return db;
}

parentPort!.on("message", (r: ReadRequest) => {
  const reply = (m: ReadResponse) => parentPort!.postMessage(m);
  reply({ started: true });
  try {
    reply({ rows: prepared(connection(r.path), r.sql).all(...r.params) as Record<string, unknown>[] });
  } catch (e) {
    reply({ error: e instanceof Error ? e.message : String(e) });
  }
});
