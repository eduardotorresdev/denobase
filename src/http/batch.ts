import type { Context, Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import type { RateLimits } from "./rate_limit.ts";
import { ApiError, badRequest, forbidden } from "../core/errors.ts";
import { tx } from "../core/db.ts";
import { getCollection } from "../core/registry.ts";
import { exists as rowExists } from "../store/sqlite.ts";
import { formEntries, formToData, JSON_PAYLOAD, required, str, uploadLimit, validate } from "./form.ts";
import { withDirectUploads } from "./direct_upload.ts";
import { allFields } from "../engine/fields.ts";
import { boundaryOf, spoolMultipart } from "../files/spool.ts";

/** PB core.InternalRequest. */
interface InternalRequest {
  method: string;
  url: string;
  body?: Record<string, unknown>;
  /** Uploads sent as multipart "requests.<i>.<field>", PB's batch file fields. */
  files?: Map<string, File[]>;
}

/** PB apis.ValidBatchActions: only record writes may be batched. */
const ON_RECORD = /^(PATCH|DELETE) \/api\/collections\/([^/?]+)\/records\/([^/?]+)(\?.*)?$/;
const ON_COLLECTION = /^(PUT|POST) \/api\/collections\/([^/?]+)\/records()(\?.*)?$/;

/** The rate limit tag of each method (PB checks every request of a batch as its own). */
const ACTION: Record<string, string> = { POST: "create", PATCH: "update", DELETE: "delete" };

/** A failed sub-request: rolls the batch back and carries the sub-response PB nests under requests.<i>. */
class SubRequestFailed extends Error {
  constructor(readonly index: number, readonly response: ApiError) {
    super("Batch request failed.");
  }
}

/** POST /api/batch, PB batch: every request in one transaction, all or nothing. */
export function batchRoutes(app: Hono<AppEnv>, ctx: Ctx, limits: RateLimits): void {
  app.post("/api/batch", async (c) => {
    const cfg = ctx.settings.batch;
    if (!cfg.enabled || cfg.maxRequests <= 0) throw forbidden("Batch requests are not allowed.");
    let form: { requests?: unknown };
    try {
      form = await readBatch(c, ctx);
    } catch {
      throw badRequest("Failed to read the submitted batch data.");
    }
    const requests = (Array.isArray(form?.requests) ? form.requests : []) as InternalRequest[];
    validate({
      requests: !requests.length
        ? required
        : requests.length > cfg.maxRequests
        ? { code: "validation_length_too_long", message: `The length must be no more than ${cfg.maxRequests}.` }
        : null,
    }, "Invalid batch request data.");
    try {
      const results = await withTimeout(tx(ctx.db, () => run(c, ctx, requests, limits)), cfg.timeout);
      return c.json(results);
    } catch (e) {
      if (!(e instanceof SubRequestFailed)) throw badRequest("Batch transaction failed.");
      const failed = { code: "batch_request_failed", message: "Batch request failed.", response: e.response.toJSON() };
      throw badRequest(
        "Batch transaction failed.",
        { requests: { [e.index]: failed } } as unknown as ApiError["data"],
      );
    }
  });
}

/** Each request runs its record action straight on the engine, as PB does, nested in the batch tx (a savepoint each). */
async function run(c: Context<AppEnv>, ctx: Ctx, requests: InternalRequest[], limits: RateLimits) {
  const results: { body: unknown; status: number }[] = [];
  for (const [i, r] of requests.entries()) {
    try {
      const a = resolve(ctx, r);
      if (!a) throw badRequest();
      const col = getCollection(a.collection, ctx.collections);
      if (!col.view) limits.checkCollection(c, col, r.method.toUpperCase(), r.url.split("?")[0], [ACTION[a.method]]);
      const base = {
        collection: getCollection(a.collection, ctx.collections).slug,
        req: ctx.s.makeReq(ctx.store, c.get("user")),
        expand: a.query.get("expand") || undefined,
        fields: a.query.get("fields") || undefined,
      };
      if (a.method === "DELETE") {
        await ctx.s.remove({ ...base, id: a.id });
        results.push({ body: null, status: 204 });
        continue;
      }
      const col = getCollection(a.collection, ctx.collections);
      const data = withDirectUploads(ctx, c.get("user"), col, { ...r.body, ...(r.files && formToData(r.files, col)) });
      const body = a.method === "PATCH"
        ? await ctx.s.update({ ...base, id: a.id, data })
        : await ctx.s.create({ ...base, data });
      results.push({ body, status: 200 });
    } catch (e) {
      if (e instanceof ApiError) throw new SubRequestFailed(i, e);
      console.error(e);
      throw new SubRequestFailed(i, new ApiError(500, "Something went wrong while processing your request."));
    }
  }
  return results;
}

/** JSON body, or multipart with the requests in @jsonPayload and files keyed "requests.<i>.<field>". */
async function readBatch(c: Context<AppEnv>, ctx: Ctx): Promise<{ requests?: unknown }> {
  const boundary = boundaryOf(c.req.header("content-type") ?? "");
  if (!boundary) return await c.req.json();
  // Parts may come before the @jsonPayload that says which collection they target: keep up to the largest limit of
  // any file field, one byte more so an oversize part stays oversize, and let the sub-request apply the exact one.
  const max = Math.max(0, ...ctx.collections.flatMap((col) => allFields(col).map(uploadLimit))) + 1;
  const entries = formEntries(await spoolMultipart(c.req.raw.body, boundary, () => max));
  const form = JSON.parse(String(entries.get(JSON_PAYLOAD)?.[0] ?? "{}")) as { requests?: unknown };
  if (!Array.isArray(form.requests)) return form;
  for (const [key, values] of entries) {
    const m = key.match(/^requests\.(\d+)\.(.+)$/);
    const r = m && (form.requests[Number(m[1])] as InternalRequest | undefined);
    if (!r || typeof r !== "object") continue;
    const files = values.filter((v): v is File => v instanceof File);
    if (!files.length) continue;
    r.files ??= new Map();
    r.files.set(m![2], [...(r.files.get(m![2]) ?? []), ...files]);
  }
  return form;
}

/** PUT upserts: an existing body.id updates (PATCH), anything else creates (POST) keeping that id. */
function resolve(
  ctx: Ctx,
  r: InternalRequest,
): { method: string; collection: string; id: string; query: URLSearchParams } | null {
  if (!r || typeof r.method !== "string" || typeof r.url !== "string") return null;
  const full = `${r.method.toUpperCase()} ${r.url}`;
  const m = full.match(ON_RECORD) ?? full.match(ON_COLLECTION);
  if (!m) return null;
  const target = { collection: decodeURIComponent(m[2]), query: new URLSearchParams(m[4]) };
  if (m[1] !== "PUT") return { ...target, method: m[1], id: decodeURIComponent(m[3]) };
  const id = str(r.body?.id);
  const exists = !!id && rowExists(ctx.db, getCollection(target.collection, ctx.collections), id);
  return { ...target, method: exists ? "PATCH" : "POST", id };
}

async function withTimeout<T>(p: Promise<T>, seconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("batch transaction timeout")), (seconds > 0 ? seconds : 3) * 1000);
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    clearTimeout(timer);
  }
}
