import { currentSpan } from "../context.ts";
import { type Span, SpanKind } from "../span.ts";
import { failSpan } from "../tracer.ts";
import { normalizeSql } from "../sql.ts";
import { traceSettings } from "./child.ts";

/** System tables of the auxiliary db: their own writes must never trace themselves. */
const AUX = new Set(["_logs", "_spans"]);

/** A statement slower than this gets a `db.query` span of its own. */
export const SLOW_QUERY_MS = 50;

/**
 * Times one SQLite statement for the trace around it. A span per statement cost a good share of a write, so the
 * statement only counts on the span it runs under (db.statements, db.statements_ms: usually the transaction's); a
 * statement slower than SLOW_QUERY_MS, or one that fails, still gets its own `db.query` client span (OTel db
 * semconv) with the SQL. sql is the statement as prepared (params apart), normalized before it is kept; rows, when
 * the call returns them, set db.response.returned_rows.
 */
export function traceQuery<T>(operation: string, collection: string, sql: string, fn: () => T): T {
  if (AUX.has(collection)) return fn();
  const parent = currentSpan();
  if (!parent?.isRecording) return fn();
  const t0 = performance.now();
  let out: T;
  try {
    out = fn();
  } catch (e) {
    const span = querySpan(parent, operation, collection, sql, t0);
    failSpan(span, e);
    span.end();
    throw e;
  }
  const ms = performance.now() - t0;
  parent.increment("db.statements", 1).increment("db.statements_ms", ms);
  if (ms > SLOW_QUERY_MS) {
    const span = querySpan(parent, operation, collection, sql, t0);
    if (Array.isArray(out)) span.setAttribute("db.response.returned_rows", out.length);
    span.end();
  }
  return out;
}

/** The `db.query` span of a statement that began at t0 under parent; the caller ends it. */
function querySpan(parent: Span, operation: string, collection: string, sql: string, t0: number): Span {
  const span = parent.trace!.start("db.query", parent.id, false, {
    kind: SpanKind.client,
    startedAt: t0,
    attributes: {
      "db.system.name": "sqlite",
      "db.operation.name": operation,
      "db.collection.name": collection || undefined,
    },
  });
  // A head-dropped trace keeps the raw text in memory and normalizes only if the tail keeps it (Tracer.finish):
  // most such traces are thrown away, and the regexes are the costly part of a db span.
  if (traceSettings()?.recordDbText) span.setAttribute("db.query.text", span.sampled ? normalizeSql(sql) : sql);
  return span;
}
