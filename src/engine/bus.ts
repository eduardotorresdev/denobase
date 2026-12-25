import type { DatabaseSync } from "node:sqlite";
import { collections } from "../core/registry.ts";
import { selectRow } from "../store/sqlite.ts";
import { notifyRemote, onRecordEvent, type RecordAction } from "./events.ts";

interface RecordWrite {
  slug: string;
  id: string;
  action: RecordAction;
  row?: Record<string, unknown>;
}

/** Sends every write of this connection out of the thread, after its commit; a delete carries the row it removed. */
export function sendRecordEvents(db: DatabaseSync, send: (e: RecordWrite) => void): () => void {
  return onRecordEvent({
    changed: (e) => {
      if (e.db === db && !e.remote) send({ slug: e.collection.slug, id: e.id, action: e.action });
    },
    deleting: (e) => {
      if (e.db !== db || e.remote) return Promise.resolve();
      const row = selectRow(db, e.collection.slug, e.id);
      return Promise.resolve(() => send({ slug: e.collection.slug, id: e.id, action: "delete", row }));
    },
  });
}

/**
 * Relays the record writes of this thread's connection to the other threads on the same db file, and theirs to this
 * thread's remote listeners (notifyRemote), over a BroadcastChannel named after the file. A receiver reads the
 * committed row. Returns the function that stops it.
 */
export function shareRecordEvents(db: DatabaseSync, path: string): () => void {
  const channel = new BroadcastChannel(`denobase:records:${path}`);
  const off = sendRecordEvents(db, (e) => channel.postMessage(e));
  channel.onmessage = (m: MessageEvent<RecordWrite>) => {
    const collection = collections.find((c) => c.slug === m.data.slug);
    if (!collection) return;
    notifyRemote({ db, collection, id: m.data.id, action: m.data.action, remote: true, row: m.data.row });
  };
  return () => {
    off();
    channel.close();
  };
}
