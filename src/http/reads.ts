import type { Context, Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import { ApiError, badRequest } from "../core/errors.ts";
import { getCollection } from "../core/registry.ts";
import type { RateLimits } from "./rate_limit.ts";
import { filterParams } from "../engine/request.ts";
import { digits, required, validate } from "./form.ts";
import { requestHeaders } from "./routes.ts";

/** Reads PB does not have: totals per group, and several reads in one request. Access rules are those of a GET. */

const names = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

export function readRoutes(app: Hono<AppEnv>, ctx: Ctx, limits: RateLimits): void {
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

  app.post("/api/query", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      throw badRequest("Failed to read the submitted query data.");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw badRequest("Failed to read the submitted query data.");
    }
    const reads = Object.entries(body);
    validate({
      reads: !reads.length
        ? required
        : reads.length > MAX_READS
        ? { code: "validation_length_too_long", message: `The length must be no more than ${MAX_READS}.` }
        : null,
      // A name starts a path, and one that is a number would not keep its place in the object.
      ...Object.fromEntries(
        reads.filter(([name]) => !/^[A-Za-z_]\w*$/.test(name)).map((
          [name],
        ) => [name, { code: "validation_match_invalid", message: "Invalid value format." }]),
      ),
    }, "Invalid query request data.");
    const results: Results = new Map();
    // One after the other: a read may use what any before it brought.
    for (const [name, read] of reads) results.set(name, await answer(c, ctx, limits, read, results));
    return c.json(Object.fromEntries(results));
  });
}

const MAX_READS = 20;
type Results = Map<string, { status: number; body: unknown }>;

/** The status and body the read's own GET would answer; a failed one does not stop the others. */
async function answer(c: Context<AppEnv>, ctx: Ctx, limits: RateLimits, read: unknown, results: Results) {
  try {
    return { status: 200, body: await run(c, ctx, limits, read, results) };
  } catch (e) {
    if (!(e instanceof ApiError)) console.error(e);
    const error = e instanceof ApiError ? e : new ApiError(500, "Something went wrong while processing your request.");
    return { status: error.status, body: error.toJSON() };
  }
}

/** What a read may say, as the query params of the two GETs. Anything else is refused: a typo would widen the read. */
const ONE = ["collection", "id", "expand", "fields", "count"];
const LIST = ["collection", "filter", "sort", "page", "perPage", "skipTotal", "expand", "fields", "count"];

function run(c: Context<AppEnv>, ctx: Ctx, limits: RateLimits, read: unknown, results: Results): Promise<unknown> {
  if (!read || typeof read !== "object" || Array.isArray(read)) throw badRequest("Invalid read.");
  const allowed = "id" in read ? ONE : LIST;
  const q: Record<string, string> = {};
  for (const [k, v] of Object.entries(read)) {
    if (!allowed.includes(k)) throw badRequest(`Unknown option "${k}".`);
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") {
      throw badRequest(`Invalid option "${k}".`);
    }
    q[k] = String(v);
  }
  const { s } = ctx;
  const col = getCollection(q.collection ?? "", ctx.collections);
  // Each read counts as the GET it stands for: twenty in one request would go around the collection's rule.
  const one = q.id !== undefined;
  const path = `/api/collections/${q.collection}/records${one ? `/${q.id}` : ""}`;
  limits.checkCollection(c, col, "GET", path, [one ? "view" : "list"]);
  const base = {
    collection: col.slug,
    req: s.makeReq(ctx.store, c.get("user")),
    expand: q.expand || undefined,
    fields: q.fields || undefined,
    count: q.count || undefined,
  };
  if (one) {
    const from = /^\{:(\w[\w.]*)\}$/.exec(q.id);
    const id = from ? lookup(results, from[1]) : q.id;
    if (typeof id !== "string") throw badRequest(`{:${from![1]}} is not an id.`);
    return s.findById({ ...base, id });
  }
  return s.find({
    ...base,
    filter: q.filter || undefined,
    params: Object.fromEntries(filterParams(q.filter ?? "").map((path) => [path, lookup(results, path)])),
    sort: q.sort || undefined,
    page: digits(q.page) || undefined,
    perPage: digits(q.perPage) || undefined,
    skipTotal: q.skipTotal === "true",
    requestInfo: { query: q, headers: requestHeaders(c) },
  });
}

/** The value at `name.path` in what the earlier reads answered: only what the reader was already given. */
function lookup(results: Results, path: string): unknown {
  const [name, ...keys] = path.split(".");
  const read = results.get(name);
  if (!read) throw badRequest(`{:${path}} names no earlier read.`);
  if (read.status !== 200) throw badRequest(`{:${path}} has no value: the read "${name}" failed.`);
  let v = read.body;
  for (const k of keys) {
    if (v === null || typeof v !== "object" || !Object.hasOwn(v, k)) throw badRequest(`{:${path}} has no value.`);
    v = (v as Record<string, unknown>)[k];
  }
  return v;
}
