import { prepared, txSync } from "../core/db.ts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { CollectionConfig } from "../core/types.ts";
import { stamp } from "../core/time.ts";
import { badRequest } from "../core/errors.ts";
import { compileOver, paging } from "./aux_db.ts";
import type { AttrValue, SpanEvent, SpanRecord } from "./span.ts";
import { deleteInBatches, deleteOldestInBatches } from "../cron/tasks/batched_delete.ts";
import type { Page } from "../logs/mod.ts";
import { type Hist, histAdd, histIndex, histParse, histQuantile, histText, hourWindow } from "./histogram.ts";
import { ADMIN_UI_ATTR } from "./instrument/http.ts";

/** _spans read like a collection, as _logs is, so PB filter/sort compile against it (attributes.* included). */
const SPANS: CollectionConfig = {
  slug: "_spans",
  fields: [
    { name: "traceId", type: "text" },
    { name: "parentId", type: "text" },
    { name: "name", type: "text" },
    { name: "kind", type: "number" },
    { name: "status", type: "number" },
    { name: "start", type: "number" },
    { name: "duration", type: "number" },
    { name: "root", type: "number" },
    { name: "rootName", type: "text" },
    { name: "attributes", type: "json" },
    { name: "events", type: "json" },
  ],
};

/** A request's root ("GET /api/..."): the slowest routes leave out cron runs, workers and other roots. */
const HTTP_ROOT = /^[A-Z]+ \//;

/** A PB filter over any span of the trace, alone or with the period its root must start in (a PB date). */
export type TraceQuery = string | { filter?: string; since?: string };

/** A flat OTel-style attribute name, the only shape stats?groupBy=attribute takes. */
const ATTR_KEY = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/i;

/** Row ceiling of _spans whatever maxDays says: the cleanup job trims the oldest beyond it. */
export const MAX_SPAN_ROWS = 200_000;

/** attributes and events each keep at most this much JSON; past it only the marker stays. */
export const MAX_JSON = 8 << 10;

/** A stored span as the API answers it. */
export interface StoredSpan extends Omit<SpanRecord, "root"> {
  root: boolean;
  rootName: string;
  created: string;
}

/** One trace as the list shows it: its root, plus how many spans and errors it holds. */
export interface TraceSummary {
  traceId: string;
  id: string;
  name: string;
  kind: number;
  status: number;
  start: number;
  duration: number;
  created: string;
  attributes: Record<string, unknown>;
  spanCount: number;
  errorCount: number;
}

export interface SpanNode extends StoredSpan {
  children: SpanNode[];
}

export interface TraceStats {
  date: string;
  total: number;
  errors: number;
  p50: number;
  p95: number;
  p99: number;
}

const json = (v: unknown): string => {
  const s = JSON.stringify(v ?? {});
  return s.length > MAX_JSON ? JSON.stringify(Array.isArray(v) ? [{ name: "truncated" }] : { truncated: true }) : s;
};

const parse = (v: unknown, fallback: unknown) => {
  try {
    return typeof v === "string" ? JSON.parse(v) : v ?? fallback;
  } catch {
    return fallback;
  }
};

function toSpan(r: Record<string, unknown>): StoredSpan {
  return {
    id: String(r.id),
    traceId: String(r.traceId),
    parentId: String(r.parentId ?? ""),
    name: String(r.name ?? ""),
    kind: Number(r.kind ?? 0) as SpanRecord["kind"],
    status: Number(r.status ?? 0) as SpanRecord["status"],
    start: Number(r.start ?? 0),
    duration: Number(r.duration ?? 0),
    root: Number(r.root) === 1,
    rootName: String(r.rootName ?? ""),
    attributes: parse(r.attributes, {}) as SpanRecord["attributes"],
    events: parse(r.events, []) as SpanEvent[],
    created: String(r.created ?? ""),
  };
}

function toSummary(r: Record<string, unknown>): TraceSummary {
  const s = toSpan(r);
  return {
    traceId: s.traceId,
    id: s.id,
    name: s.name,
    kind: s.kind,
    status: s.status,
    start: s.start,
    duration: s.duration,
    created: s.created,
    attributes: s.attributes,
    spanCount: Number(r.spanCount),
    errorCount: Number(r.errorCount),
  };
}

/** One statement over SLOW_QUERY_MS, by its normalized text (Spans.slowQueries). */
export interface SlowQueryGroup {
  sql: string;
  /** The collection the store ran it for; "" for SQL of the app's own (selectRows). */
  collection: string;
  count: number;
  avgMs: number;
  maxMs: number;
  totalMs: number;
  lastSeen: string;
  /** The trace that holds its slowest run. */
  traceId: string;
}

/** Count, failures and nearest-rank p50/p95 of a set of root durations. */
export interface TraceFigures {
  total: number;
  errors: number;
  p50: number;
  p95: number;
}

export interface TraceOverview {
  current: TraceFigures;
  previous: TraceFigures;
  hours: (TraceFigures & { date: string })[];
  routes: (TraceFigures & { name: string })[];
  /** Failed cron runs (roots named `cron <id>`) of each half, and per hour of the current one. */
  cronFailed: { current: number; previous: number; hours: { date: string; failed: number }[] };
}

type HBucket = { total: number; errors: number; hist: Hist };
const hbucket = (): HBucket => ({ total: 0, errors: 0, hist: new Map() });
function hmerge(b: HBucket, r: HBucket) {
  b.total += r.total;
  b.errors += r.errors;
  for (const [k, n] of r.hist) histAdd(b.hist, k, n);
}
type RollupRow = { hour: string; name: string; total: number; errors: number; hist: string };
type Rollup = HBucket & { hour: string; name: string };
function roll(acc: Map<string, Rollup>, hour: string, name: string, status: number, ms: number) {
  const r = acc.getOrInsertComputed(`${hour}\u0000${name}`, () => ({ hour, name, ...hbucket() }));
  r.total++;
  if (status === 2) r.errors++;
  histAdd(r.hist, histIndex(ms));
}

function hfigures(b: HBucket): TraceFigures {
  return {
    total: b.total,
    errors: b.errors,
    p50: histQuantile(b.hist, b.total, 0.5) ?? 0,
    p95: histQuantile(b.hist, b.total, 0.95) ?? 0,
  };
}

/** Nearest-rank percentiles of rows holding a duration d, its rank rn and their count n. */
const PERCENTILES = [50, 95, 99].map((p) => `IFNULL(MIN(CASE WHEN rn >= 0.${p} * n THEN d END), 0) AS p${p}`).join(
  ", ",
);

/** Hour of a root, as PB's logs stats write it. */
const HOUR = `strftime('%Y-%m-%d %H:00:00', "_spans"."created")`;

/**
 * The page's roots first, then each one's count and errors from its own spans: the counts run only for the rows
 * returned, never for every matching root before ORDER BY/LIMIT. Both read the traceId index (`+status` keeps the
 * planner off idx_spans_status_created, which made one subquery scan every failed span per root).
 */
const summarySql = (where: string, order: string) =>
  `SELECT p.*,
    (SELECT COUNT(*) FROM "_spans" s WHERE s."traceId" = p."traceId") AS "spanCount",
    (SELECT COUNT(*) FROM "_spans" s WHERE s."traceId" = p."traceId" AND +s."status" = 2) AS "errorCount"
  FROM (SELECT "_spans".* FROM "_spans" WHERE ${where} ${order} LIMIT ? OFFSET ?) p`;

/**
 * Spans in the auxiliary db, next to _logs (PB keeps observability apart from the data so it never contends with
 * record writes). One row per span; a trace is its rows by traceId and the list reads only roots.
 */
export class Spans {
  constructor(readonly db: DatabaseSync) {
    db.exec(`CREATE TABLE IF NOT EXISTS _spans (
      id TEXT PRIMARY KEY NOT NULL, "traceId" TEXT NOT NULL, "parentId" TEXT DEFAULT '' NOT NULL,
      name TEXT DEFAULT '' NOT NULL, kind INTEGER DEFAULT 0 NOT NULL, status INTEGER DEFAULT 0 NOT NULL,
      start INTEGER DEFAULT 0 NOT NULL, duration REAL DEFAULT 0 NOT NULL, root INTEGER DEFAULT 0 NOT NULL,
      "rootName" TEXT DEFAULT '' NOT NULL, attributes JSON DEFAULT '{}' NOT NULL, events JSON DEFAULT '[]' NOT NULL,
      created TEXT DEFAULT '' NOT NULL, updated TEXT DEFAULT '' NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_spans_trace ON _spans ("traceId");
      DROP INDEX IF EXISTS idx_spans_root_created;
      CREATE INDEX IF NOT EXISTS idx_spans_root_created_duration ON _spans (root, created, duration);
      DROP INDEX IF EXISTS idx_spans_name;
      CREATE INDEX IF NOT EXISTS idx_spans_name_created ON _spans (name, created);
      CREATE INDEX IF NOT EXISTS idx_spans_created ON _spans (created);
      CREATE INDEX IF NOT EXISTS idx_spans_status_created ON _spans (status, created);`);
    this.#ensureRollup();
  }

  /**
   * _spans_hourly holds, per hour and root name, the count, the failures and a log-scale histogram of the durations:
   * what the admin home reads, so its figures cost a few hundred small rows instead of a pass over a day of roots
   * (seconds at a million spans, with the event loop blocked). Built once from the stored roots when it is new.
   */
  #ensureRollup(): void {
    if (this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_spans_hourly'`).get()) return;
    txSync(this.db, () => {
      // Another connection (the job worker) may have built it while this one waited for the lock.
      if (this.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_spans_hourly'`).get()) return;
      this.db.exec(`CREATE TABLE _spans_hourly (hour TEXT NOT NULL, name TEXT NOT NULL, total INTEGER NOT NULL,
          errors INTEGER NOT NULL, hist TEXT NOT NULL, PRIMARY KEY (hour, name)) WITHOUT ROWID`);
      const roots = this.db.prepare(
        `SELECT created, name, status, duration FROM "_spans"
           WHERE root = 1 AND json_extract(attributes, '$."${ADMIN_UI_ATTR}"') IS NULL`,
      );
      const acc = new Map<string, Rollup>();
      for (const r of roots.iterate() as Iterable<Record<string, unknown>>) {
        roll(acc, String(r.created).slice(0, 13), String(r.name), Number(r.status), Number(r.duration));
      }
      this.#mergeRollup(acc);
    });
  }

  /** Adds hour/name partials onto the stored rows (inside the caller's transaction). */
  #mergeRollup(acc: Map<string, Rollup>): void {
    if (!acc.size) return;
    const get = this.db.prepare(`SELECT total, errors, hist FROM _spans_hourly WHERE hour = ? AND name = ?`);
    const put = this.db.prepare(
      `INSERT OR REPLACE INTO _spans_hourly (hour, name, total, errors, hist) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const r of acc.values()) {
      const old = get.get(r.hour, r.name) as RollupRow | undefined;
      if (old) hmerge(r, { ...old, hist: histParse(old.hist) });
      put.run(r.hour, r.name, r.total, r.errors, histText(r.hist));
    }
  }

  /** Whole traces in one transaction: rootName is copied onto every span so a filter on it finds the children. */
  insertMany(spans: SpanRecord[], unsampled: SpanRecord[] = []): void {
    if (!spans.length && !unsampled.length) return;
    const rootName = new Map<string, string>();
    for (const s of spans) if (s.root) rootName.set(s.traceId, s.name);
    const stmt = prepared(
      this.db,
      `INSERT OR REPLACE INTO _spans (id, "traceId", "parentId", name, kind, status, start, duration, root,
       "rootName", attributes, events, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const acc = new Map<string, Rollup>();
    const at = (s: SpanRecord) => stamp(new Date(Math.floor(s.start / 1000)));
    // Every root counts, sampled or not: failed and slow traces are always kept, so the figures of the kept ones alone
    // would read worse than the app is. The admin UI's own requests stay out (ADMIN_UI_ATTR, set by the middleware).
    for (const s of [...spans, ...unsampled]) {
      if (s.root && !s.attributes?.[ADMIN_UI_ATTR]) {
        roll(acc, at(s).slice(0, 13), s.name.slice(0, 500), s.status, s.duration);
      }
    }
    txSync(this.db, () => {
      for (const s of spans) {
        const created = at(s);
        stmt.run(
          s.id,
          s.traceId,
          s.parentId,
          s.name.slice(0, 500),
          s.kind,
          s.status,
          s.start,
          s.duration,
          s.root ? 1 : 0,
          (rootName.get(s.traceId) ?? "").slice(0, 500),
          json(s.attributes),
          json(s.events),
          created,
          created,
        );
      }
      this.#mergeRollup(acc);
    });
  }

  /**
   * Roots of the traces that hold at least one span matching filter (a filter on children finds their trace), and
   * that started at or after `since`. The period goes on the roots themselves, by the (root, created) index: sent as
   * a created filter it took the any-span subquery over every span of the period (a second for a busy day).
   */
  #roots(q: TraceQuery = {}): { sql: string; params: SQLInputValue[] } {
    const { filter, since } = typeof q === "string" ? { filter: q, since: undefined } : q;
    const pb = compileOver(SPANS, filter, undefined, true);
    const params: SQLInputValue[] = [];
    let sql = `"_spans"."root" = 1`;
    if (since) {
      sql += ` AND "_spans"."created" >= ?`;
      params.push(since);
    }
    if (!pb.where) return { sql, params };
    // Children start after their root, so the subquery can skip what came before the period too.
    const period = since ? ` AND "_spans"."created" >= ?` : "";
    return {
      sql: `${sql} AND "_spans"."traceId" IN (SELECT "_spans"."traceId" FROM "_spans" ${
        pb.joins.join(" ")
      } WHERE (${pb.where})${period})`,
      params: [...params, ...pb.joinParams, ...pb.params, ...(since ? [since] : [])] as SQLInputValue[],
    };
  }

  /** PB search shape over traces: {page, perPage, totalItems, totalPages, items}; newest first by default. */
  listTraces(
    q: { filter?: string; since?: string; sort?: string; page?: number; perPage?: number } = {},
  ): Page<TraceSummary> {
    const { page, perPage } = paging(q, 500);
    const where = this.#roots({ filter: q.filter, since: q.since });
    const order = compileOver(SPANS, undefined, q.sort || "-start", true).orderBy;
    const totalItems = Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM "_spans" WHERE ${where.sql}`).get(...where.params) as { n: number })
        .n,
    );
    const rows = this.db.prepare(summarySql(where.sql, order))
      .all(...where.params, perPage, (page - 1) * perPage) as Record<string, unknown>[];
    const items = rows.map(toSummary);
    return { page, perPage, totalItems, totalPages: Math.ceil(totalItems / perPage), items };
  }

  spans(traceId: string): StoredSpan[] {
    return (this.db.prepare(`SELECT * FROM "_spans" WHERE "traceId" = ? ORDER BY start, id`).all(traceId) as Record<
      string,
      unknown
    >[]).map(toSpan);
  }

  /**
   * The trace as a tree under its local root, children by start. Spans whose parent is not stored (dropped by
   * minDurationMs, or the remote caller) hang from the root so nothing recorded goes missing.
   */
  getTrace(traceId: string): { traceId: string; root: SpanNode; spans: number } | null {
    const all = this.spans(traceId);
    const rootSpan = all.find((s) => s.root);
    if (!rootSpan) return null;
    const nodes = new Map(all.map((s) => [s.id, { ...s, children: [] as SpanNode[] }]));
    const root = nodes.get(rootSpan.id)!;
    for (const n of nodes.values()) {
      if (n === root) continue;
      (nodes.get(n.parentId) ?? root).children.push(n);
    }
    return { traceId, root, spans: all.length };
  }

  /**
   * Count, errors and nearest-rank duration percentiles of the roots for each value of the SQL expression `by`
   * (all of them together when null), computed in SQL by a window ordered by duration inside each group.
   */
  #figures(by: string | null, filter: TraceQuery | undefined, order: string, limit = -1) {
    const where = this.#roots(filter);
    const partition = by ? `PARTITION BY ${by}` : "";
    const rows = this.db.prepare(
      `WITH r AS (SELECT ${by ?? "NULL"} AS value, "_spans".duration AS d, "_spans".status AS st,
         ROW_NUMBER() OVER (${partition} ORDER BY "_spans".duration) AS rn,
         COUNT(*) OVER (${partition}) AS n
       FROM "_spans" WHERE ${where.sql})
       SELECT value, IFNULL(MAX(n), 0) AS total, IFNULL(SUM(st = 2), 0) AS errors,
         ${PERCENTILES}
       FROM r ${by ? "GROUP BY value" : ""} ORDER BY ${order} LIMIT ?`,
    ).all(...where.params, limit) as unknown as ({ value: AttrValue } & TraceFigures & { p99: number })[];
    return rows.map(({ value, p99, ...figures }) => ({ value, p99, figures }));
  }

  /** Traces per hour. */
  stats(filter?: TraceQuery): TraceStats[] {
    return this.#figures(HOUR, filter, "value")
      .map(({ value, figures, p99 }) => ({ date: `${value}.000Z`, ...figures, p99 }));
  }

  /** Whole-period figures of the roots (stats?groupBy=total): real percentiles, not the worst hourly ones. */
  overall(filter?: TraceQuery): TraceFigures & { p99: number } {
    const [{ figures, p99 }] = this.#figures(null, filter, "value");
    return { ...figures, p99 };
  }

  /**
   * stats() and overall() together: the filter (any span of the trace, the costly part) runs once for both. Not from
   * _spans_hourly even without a filter: it leaves the admin UI's traces out and counts the unsampled ones, so its
   * figures would not match the list shown beside these.
   */
  hourly(filter?: TraceQuery): { hours: TraceStats[]; total: TraceFigures & { p99: number } } {
    const where = this.#roots(filter);
    const rows = this.db.prepare(
      `WITH r AS MATERIALIZED (SELECT ${HOUR} AS hour, "_spans".duration AS d, "_spans".status AS st
         FROM "_spans" WHERE ${where.sql}),
       ranked AS (
         SELECT hour, d, st, ROW_NUMBER() OVER (PARTITION BY hour ORDER BY d) AS rn, COUNT(*) OVER (PARTITION BY hour) AS n
         FROM r
         UNION ALL
         SELECT NULL, d, st, ROW_NUMBER() OVER (ORDER BY d), COUNT(*) OVER () FROM r)
       SELECT hour, MAX(n) AS total, SUM(st = 2) AS errors, ${PERCENTILES}
       FROM ranked GROUP BY hour ORDER BY hour`,
    ).all(...where.params) as unknown as ({ hour: string | null } & TraceFigures & { p99: number })[];
    // The whole period is the group with no hour, first in the order; missing when nothing matched.
    const [all, ...hours] = rows;
    const { hour: _, ...total } = all ?? { hour: null, total: 0, errors: 0, p50: 0, p95: 0, p99: 0 };
    return { hours: hours.map(({ hour, ...f }) => ({ date: `${hour}.000Z`, ...f })), total };
  }

  /** The slowest root names by p95 (stats?groupBy=name). */
  slowest(filter?: TraceQuery, limit = 10): ({ name: string } & TraceFigures)[] {
    return this.#figures(`"_spans".name`, filter, "p95 DESC", limit)
      .map(({ value, figures }) => ({ name: String(value), ...figures }));
  }

  /**
   * Roots grouped by the value of one of their attributes (stats?groupBy=attribute&key=assistente.origem), slowest
   * p95 first; roots without it group under null. key is a flat attribute name, checked before it reaches the SQL.
   */
  byAttribute(key: string, filter?: TraceQuery, limit = 50): ({ value: AttrValue } & TraceFigures)[] {
    if (!ATTR_KEY.test(key)) throw badRequest("Invalid attribute key.");
    return this.#figures(`json_extract("_spans".attributes, '$."${key}"')`, filter, "p95 DESC", limit)
      .map(({ value, figures }) => ({ value, ...figures }));
  }

  /**
   * The admin home's trace figures from _spans_hourly: per hour, per half (the last `hours` against the ones before,
   * for the deltas) and the slowest request routes of the current half. Percentiles come from the histogram buckets
   * (each about 10% wide), which is precision enough for a dashboard and keeps this a read of a few hundred rows.
   * Routes rank only with at least `minRoute` traces: a route seen 4 times has no p95 worth ranking.
   */
  overview(now: Date, hours = 24, minRoute = 20): TraceOverview {
    const { mid, from } = hourWindow(now, hours);
    const rows = this.db.prepare(`SELECT hour, name, total, errors, hist FROM _spans_hourly WHERE hour >= ?`)
      .all(from) as RollupRow[];
    const cur = hbucket(), prev = hbucket(), byHour = new Map<string, HBucket>(), byName = new Map<string, HBucket>();
    const cronFailed = { current: 0, previous: 0, hours: new Map<string, number>() };
    for (const row of rows) {
      const r = { ...row, hist: histParse(row.hist) };
      const cronErrors = r.name.startsWith("cron ") ? r.errors : 0;
      if (r.hour < mid) {
        hmerge(prev, r);
        cronFailed.previous += cronErrors;
        continue;
      }
      if (cronErrors) {
        cronFailed.current += cronErrors;
        cronFailed.hours.set(r.hour, (cronFailed.hours.get(r.hour) ?? 0) + cronErrors);
      }
      hmerge(cur, r);
      hmerge(byHour.getOrInsertComputed(r.hour, hbucket), r);
      hmerge(byName.getOrInsertComputed(r.name, hbucket), r);
    }
    return {
      current: hfigures(cur),
      previous: hfigures(prev),
      hours: [...byHour.entries()].sort(([a], [b]) => (a < b ? -1 : 1))
        .map(([h, b]) => ({ date: `${h}:00:00.000Z`, ...hfigures(b) })),
      routes: [...byName.entries()].filter(([name, b]) => HTTP_ROOT.test(name) && b.total >= minRoute)
        .map(([name, b]) => ({ name, ...hfigures(b) }))
        .sort((a, b) => b.p95 - a.p95).slice(0, 5),
      cronFailed: {
        current: cronFailed.current,
        previous: cronFailed.previous,
        hours: [...cronFailed.hours.entries()].map(([h, n]) => ({ date: `${h}:00:00.000Z`, failed: n })),
      },
    };
  }

  /**
   * The newest failed or slow roots since `since`, newest first, read backwards along the (root, created) index.
   * denobase's own maintenance crons (`cron __x__`) count only when they failed: their slowness is the job worker
   * waiting on a WAL checkpoint, and every tick of it would push the app's real problems off the list.
   */
  problems(since: Date, slowMs: number, limit = 6): TraceSummary[] {
    // Slow alone is not an issue for denobase's own maintenance crons nor for the admin UI's calls (a busy disk makes
    // them slow and the panel would list itself); their failures still are.
    const where = `"_spans".root = 1 AND "_spans".created >= ? AND ("_spans".status = 2 OR ("_spans".duration >= ?
      AND "_spans".name NOT LIKE 'cron \\_\\_%' ESCAPE '\\'
      AND json_extract("_spans".attributes, '$."${ADMIN_UI_ATTR}"') IS NULL))`;
    const rows = this.db.prepare(summarySql(where, `ORDER BY "_spans".created DESC`))
      .all(stamp(since), slowMs > 0 ? slowMs : 1e15, limit, 0) as Record<string, unknown>[];
    return rows.map(toSummary);
  }

  /**
   * The statements that got a `db.query` span for being slow (a failed one is an error, not a slow query), grouped by
   * text, the most total time first. None without settings.traces.recordDbText: there is no text to group by.
   */
  slowQueries(q: { since?: string; limit?: number } = {}): SlowQueryGroup[] {
    const text = `json_extract(attributes, '$."db.query.text"')`;
    return this.db.prepare(
      `WITH q AS (SELECT ${text} AS sql, IFNULL(json_extract(attributes, '$."db.collection.name"'), '') AS collection,
         duration, created, "traceId" FROM "_spans" WHERE name = 'db.query' AND created >= ? AND +status <> 2),
       r AS (SELECT *, ROW_NUMBER() OVER (PARTITION BY sql, collection ORDER BY duration DESC) AS n FROM q
         WHERE sql IS NOT NULL)
       SELECT sql, collection, COUNT(*) AS count, AVG(duration) AS "avgMs", MAX(duration) AS "maxMs",
         SUM(duration) AS "totalMs", MAX(created) AS "lastSeen", MAX(CASE WHEN n = 1 THEN "traceId" END) AS "traceId"
       FROM r GROUP BY sql, collection ORDER BY "totalMs" DESC LIMIT ?`,
    ).all(q.since ?? "", Math.min(q.limit || 50, 200)).map((r) => ({ ...r })) as unknown as SlowQueryGroup[];
  }

  truncate(): void {
    this.db.exec(`DELETE FROM _spans; DELETE FROM _spans_hourly`);
  }

  /** Run by the __denobaseCleanup__ job, in batches that release the write lock between them. */
  async deleteOlderThan(date: Date): Promise<void> {
    await deleteInBatches(this.db, "_spans", "created <= ?", [stamp(date)]);
    this.#dropHoursBefore(stamp(date).slice(0, 13));
  }

  /** Hours wholly before the oldest kept span leave the rollup with it (the partial hour stays until it goes). */
  #dropHoursBefore(hour: string): void {
    this.db.prepare(`DELETE FROM _spans_hourly WHERE hour < ?`).run(hour);
  }

  /** Keeps at most maxRows spans, deleting the oldest in batches (the cleanup job's size cap). */
  async trimTo(maxRows: number): Promise<void> {
    const n = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM _spans`).get() as { n: number }).n);
    if (n > maxRows) {
      await deleteOldestInBatches(this.db, "_spans", "created, rowid", n - maxRows);
      const oldest = this.db.prepare(`SELECT MIN(created) AS c FROM _spans`).get() as { c: string | null };
      if (oldest.c) this.#dropHoursBefore(oldest.c.slice(0, 13));
    }
  }
}
