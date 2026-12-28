import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import { getCollection } from "../core/registry.ts";
import { digits } from "./form.ts";
import { requestHeaders } from "./routes.ts";

/** Reads PB does not have: totals per group. The access rules are the ones of a normal GET. */

const names = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function readRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const { s } = ctx;
  app.get("/api/collections/:c/aggregate", async (c) => {
    const q = c.req.query();
    return c.json(
      await s.aggregate({
        collection: getCollection(c.req.param("c"), ctx.collections).slug,
        req: s.makeReq(ctx.store, c.get("user")),
        filter: q.filter || undefined,
        groupBy: names(q.groupBy),
        sum: names(q.sum),
        avg: names(q.avg),
        min: names(q.min),
        max: names(q.max),
        sort: q.sort || undefined,
        limit: digits(q.limit) || undefined,
        requestInfo: { query: q, headers: requestHeaders(c) },
      }),
    );
  });
}
