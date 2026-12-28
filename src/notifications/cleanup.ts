import type { DatabaseSync } from "node:sqlite";
import { stamp } from "../core/time.ts";
import { deleteInBatches } from "../cron/tasks/batched_delete.ts";

/**
 * Drops send log rows older than `date` (settings.notifications.maxDays). A queued row is a send still to happen, so
 * it stays whatever its age. A no-op where the consumer never registered the notifications collections.
 */
export async function cleanupSendLog(db: DatabaseSync, date: Date): Promise<number> {
  if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_notifications'`).get()) return 0;
  return await deleteInBatches(db, "_notifications", "created <= ? AND status <> 'queued'", [stamp(date)]);
}
