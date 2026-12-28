import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import { notFound } from "../core/errors.ts";
import { digits } from "./form.ts";
import { superuser } from "./guards.ts";
import { SLOW_QUERY_MS } from "../telemetry/instrument/store.ts";
import { explainSlow } from "../telemetry/slow_queries.ts";

const TRACE_ID = /^[0-9a-f]{32}$/;
/** `since` is a PB date ("2026-01-02 10:00:00.000Z"), compared as text with the stored created; anything else is ignored. */
const since = (v: string | undefined) =>
  v && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(\.\d+)?Z?$/.test(v) ? v.replace("T", " ") : undefined;

/**
 * Denobase-only traces API (PB has none), shaped like the logs API: superuser-only list, stats, view, truncate.
 * The tracing middleware skips these paths, so reading traces never records new ones.
 */
export function traceRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  app.use("/api/traces/*", superuser, async (_c, next) => {
    // A trace that just finished may still wait for its batch.
    ctx.tracer.flush();
    await next();
  });
  app.get("/api/traces", (c) => {
    const q = c.req.query();
    return c.json(
      ctx.traces.listTraces({
        filter: q.filter,
        since: since(q.since),
        sort: q.sort,
        page: digits(q.page),
        perPage: digits(q.perPage),
      }),
    );
  });
  app.delete("/api/traces", (c) => {
    ctx.traces.truncate();
    return c.body(null, 204);
  });
  app.get("/api/traces/stats", (c) => {
    const filter = { filter: c.req.query("filter"), since: since(c.req.query("since")) };
    if (c.req.query("groupBy") === "name") return c.json(ctx.traces.slowest(filter));
    if (c.req.query("groupBy") === "total") return c.json(ctx.traces.overall(filter));
    if (c.req.query("groupBy") === "attribute") {
      return c.json(ctx.traces.byAttribute(c.req.query("key") ?? "", filter, digits(c.req.query("limit"))));
    }
    return c.json(ctx.traces.stats(filter));
  });
  /** The Traces page's chart and figures in one read: what stats and stats?groupBy=total answer apart. */
  app.get(
    "/api/traces/stats/hourly",
    (c) => c.json(ctx.traces.hourly({ filter: c.req.query("filter"), since: since(c.req.query("since")) })),
  );
  // What the slow statements are and why: the groups with SQLite's plan in plain words (not a trace id, so no clash).
  app.get("/api/traces/queries", (c) => {
    const groups = ctx.traces.slowQueries({ since: since(c.req.query("since")), limit: digits(c.req.query("limit")) });
    const { enabled, maxDays, recordDbText } = ctx.settings.traces;
    return c.json({
      items: explainSlow(ctx.db, groups, ctx.collections),
      recording: enabled && maxDays > 0 && recordDbText,
      overMs: SLOW_QUERY_MS,
    });
  });
  app.get("/api/traces/:traceId", (c) => {
    const id = c.req.param("traceId").toLowerCase();
    const trace = TRACE_ID.test(id) ? ctx.traces.getTrace(id) : null;
    if (!trace) throw notFound();
    const logs = ctx.logs.list({ filter: `data.traceId='${id}'`, sort: "created", perPage: 100 }).items;
    return c.json({ ...trace, logs });
  });
}
