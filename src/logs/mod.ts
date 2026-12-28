import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CollectionConfig } from "../core/types.ts";
import { newId, prepared, txSync } from "../core/db.ts";
import * as sql from "../store/sqlite.ts";
import { nowStamp, stamp } from "../core/time.ts";
import { compileOver, paging } from "../telemetry/aux_db.ts";
import { currentTrace } from "../telemetry/context.ts";
import { deleteInBatches } from "../cron/tasks/batched_delete.ts";

/** A page of PB's search provider: {page, perPage, totalItems, totalPages, items}. */
export type Page<T> = {
  page: number;
  perPage: number;
  totalItems: number;
  totalPages: number;
  items: T[];
};

/** PB slog levels as stored in _logs.level. */
export const LEVEL = { debug: -4, info: 0, warn: 4, error: 8 } as const;

/** PB core.Log as the API exports it. */
export interface Log {
  id: string;
  created: string;
  data: Record<string, unknown>;
  message: string;
  level: number;
}

/** _logs read like a collection so PB's filter/sort compile against it (id, created, level, message, data.*). */
const LOGS: CollectionConfig = {
  slug: "_logs",
  fields: [
    { name: "level", type: "number" },
    { name: "message", type: "text" },
    { name: "data", type: "json" },
  ],
};

/** What counts as a failure in hourly(): the filter of the Logs page's "Errors only". */
const LOG_ERRORS = "level>=8||data.status>=400";

const MAX_MESSAGE = 8000;
const DEFAULT_MAX_DATA = 16 << 10;
/** PB's batch handler: entries are written together, this many or this late at most. */
const BATCH = 200;
export const LOGS_EVERY_MS = 3_000;

/** PB's auxiliary db: logs live apart from the data so heavy logging never contends with record writes. */
export class Logs {
  #pending: SQLInputValue[][] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** everyMs: how long an entry may wait for the batch it is written in (a serve); 0 writes each one at once. */
  constructor(readonly db: DatabaseSync, readonly everyMs = 0) {
    db.exec(`CREATE TABLE IF NOT EXISTS _logs (
      id TEXT PRIMARY KEY NOT NULL, level INTEGER DEFAULT 0 NOT NULL, message TEXT DEFAULT '' NOT NULL,
      data JSON DEFAULT '{}' NOT NULL, created TEXT DEFAULT '' NOT NULL, updated TEXT DEFAULT '' NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_logs_level ON _logs (level);
      CREATE INDEX IF NOT EXISTS idx_logs_message ON _logs (message);
      CREATE INDEX IF NOT EXISTS idx_logs_created ON _logs (created);
      CREATE INDEX IF NOT EXISTS idx_logs_created_hour ON _logs (strftime('%Y-%m-%d %H:00:00', created));`);
  }

  /** Inside a trace the entry carries data.traceId/spanId (unless given), which links logs and traces both ways. */
  add(level: number, message: string, data: Record<string, unknown>, maxDataSize = 0): void {
    const t = currentTrace();
    if (t && data.traceId === undefined) data = { ...data, traceId: t.traceId, spanId: t.spanId };
    let json = JSON.stringify(data);
    // PB drops oversized data instead of the whole entry.
    if (json.length > (maxDataSize > 0 ? maxDataSize : DEFAULT_MAX_DATA)) json = JSON.stringify({ type: data.type });
    const now = nowStamp();
    this.#pending.push([newId(), level, message.slice(0, MAX_MESSAGE), json, now, now]);
    if (!this.everyMs || this.#pending.length >= BATCH) this.flush();
    else this.#timer ??= setTimeout(() => this.flush(), this.everyMs);
  }

  /** Writes what waits; every read goes through it, so a reader never misses an entry. */
  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#pending.length) return;
    const rows = this.#pending;
    this.#pending = [];
    const sql = `INSERT INTO _logs (id, level, message, data, created, updated) VALUES (?, ?, ?, ?, ?, ?)`;
    const write = () => rows.forEach((r) => prepared(this.db, sql).run(...r));
    try {
      if (rows.length === 1) write();
      else txSync(this.db, write);
    } catch (e) {
      console.error(`logs: ${rows.length} entries were not written`, e);
    }
  }

  /** PB search provider shape: {page, perPage, totalItems, totalPages, items}. */
  list(q: { filter?: string; sort?: string; page?: number; perPage?: number; skipTotal?: boolean }): Page<Log> {
    this.flush();
    const { page, perPage } = paging(q, 1000);
    const pb = compileOver(LOGS, q.filter, q.sort);
    const items = sql.findMany(this.db, LOGS, { limit: perPage, offset: (page - 1) * perPage }, pb).map(toLog);
    // PB's search provider answers -1 totals with skipTotal: the COUNT is a second full pass over the filter.
    if (q.skipTotal) return { page, perPage, totalItems: -1, totalPages: -1, items };
    const totalItems = sql.count(this.db, LOGS, undefined, pb);
    return { page, perPage, totalItems, totalPages: Math.ceil(totalItems / perPage), items };
  }

  get(id: string): Log | null {
    this.flush();
    const row = sql.findOne(this.db, LOGS, id);
    return row ? toLog(row) : null;
  }

  /** Requests per hour, PB LogsStats. */
  stats(filter?: string): { date: string; total: number }[] {
    this.flush();
    const pb = compileOver(LOGS, filter);
    const where = pb.where ? `WHERE ${pb.where}` : "";
    const rows = this.db.prepare(
      `SELECT COUNT(*) AS total, strftime('%Y-%m-%d %H:00:00', "_logs"."created") AS date
       FROM "_logs" ${pb.joins.join(" ")} ${where} GROUP BY date ORDER BY date`,
    ).all(...pb.joinParams, ...pb.params) as { total: number; date: string }[];
    return rows.map((r) => ({ date: `${r.date}.000Z`, total: Number(r.total) }));
  }

  /** stats() with each hour's failures beside its total (LOG_ERRORS), in one pass over the logs. */
  hourly(filter?: string): { date: string; total: number; errors: number }[] {
    this.flush();
    const pb = compileOver(LOGS, filter), failed = compileOver(LOGS, LOG_ERRORS);
    const where = pb.where ? `WHERE ${pb.where}` : "";
    const rows = this.db.prepare(
      `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE ${failed.where}) AS errors,
         strftime('%Y-%m-%d %H:00:00', "_logs"."created") AS date
       FROM "_logs" ${pb.joins.join(" ")} ${where} GROUP BY date ORDER BY date`,
    ).all(...failed.params, ...pb.joinParams, ...pb.params) as { total: number; errors: number; date: string }[];
    return rows.map((r) => ({ date: `${r.date}.000Z`, total: Number(r.total), errors: Number(r.errors) }));
  }

  truncate(): void {
    this.flush();
    this.db.exec(`DELETE FROM _logs`);
    try {
      this.db.exec("VACUUM");
    } catch { /* PB only warns when the aux VACUUM fails */ }
  }

  /** PB DeleteOldLogs, run by the __pbLogsCleanup__ job. */
  async deleteOlderThan(date: Date): Promise<void> {
    await deleteInBatches(this.db, "_logs", "created <= ?", [stamp(date)]);
  }
}

function toLog(d: Record<string, unknown>): Log {
  return {
    id: String(d.id),
    created: String(d.created),
    data: (d.data ?? {}) as Record<string, unknown>,
    message: String(d.message ?? ""),
    level: Number(d.level ?? 0),
  };
}
