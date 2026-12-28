import type { Context, Hono } from "hono";
import { type AppEnv, type Ctx, tokenFromHeader } from "./app.ts";
import { tokenClaims } from "../auth/jwt.ts";
import type { CollectionConfig, Doc } from "../core/types.ts";
import { badRequest, forbidden, notFound, unauthorized } from "../core/errors.ts";
import { isSameAuth } from "../realtime/mod.ts";
import { getCollection } from "../core/registry.ts";
import { digits, readBody, required, str, truthy, validate } from "./form.ts";
import { withDirectUploads } from "./direct_upload.ts";
import { otpPhoneField } from "../core/otp_phone.ts";
import { authAlert } from "../auth/alert.ts";
import { dummyHash } from "../auth/password.ts";
import { realIp } from "./logs.ts";
import { LEVEL } from "../logs/mod.ts";

const BASE = "/api/collections/:c";

function int(v: string | undefined, def: number): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : def;
}

function authCollection(ctx: Ctx, slug: string): CollectionConfig {
  const col = getCollection(slug, ctx.collections);
  if (!col.auth) throw notFound("Missing or invalid auth collection context.");
  return col;
}

export function otpEnabled(col: CollectionConfig | undefined): boolean {
  return typeof col?.auth === "object" && !!col.auth.otp?.enabled;
}

/**
 * PB recordAuthResponse: a failed login alert is logged as a warning and never fails the login. The alert mail is
 * sent after the response (authAlert), so its failure is logged from the background.
 */
export function loginAlert(c: Context<AppEnv>, ctx: Ctx, col: CollectionConfig, recordId: string): void {
  if (typeof col.auth !== "object" || !col.auth.authAlert?.enabled) return;
  const failed = (e: unknown) =>
    mailFailed(ctx, LEVEL.warn, "[recordAuthResponse] Failed to send login alert", e, "login alert failed");
  try {
    authAlert(ctx.db, ctx.mailer, {
      collection: col.slug,
      recordId,
      ip: realIp(c, ctx),
      userAgent: c.req.header("user-agent") ?? "",
      meta: ctx.settings.meta,
      onMailError: failed,
    });
  } catch (e) {
    failed(e);
  }
}

/** PB logs a failed OTP mail as an error; the request already answered with the otpId. */
export const otpMailFailed = (ctx: Ctx, e: unknown): void =>
  mailFailed(ctx, LEVEL.error, "Failed to send OTP email", e);

/** The same for a code asked for by phone. */
const otpSendFailed = (ctx: Ctx, e: unknown): void => mailFailed(ctx, LEVEL.error, "Failed to send OTP to a phone", e);

/** To the activity log, or to the console when that fails too. */
function mailFailed(ctx: Ctx, level: number, message: string, e: unknown, fallback = message): void {
  const error = e instanceof Error ? e.message : String(e);
  try {
    ctx.logs.add(level, message, { error }, 0);
  } catch {
    console.error(fallback, error);
  }
}

/** PB RequestInfo headers: lower-cased, dashes as underscores (@request.headers.x_token). */
export function requestHeaders(c: Context<AppEnv>): Record<string, string> {
  const out: Record<string, string> = {};
  c.req.raw.headers.forEach((v, k) => (out[k.toLowerCase().replaceAll("-", "_")] = v));
  return out;
}

/** What the reader asked to get back: ?expand and ?fields. */
const shape = (c: Context<AppEnv>) => ({
  expand: c.req.query("expand") || undefined,
  fields: c.req.query("fields") || undefined,
});

/** GET/POST /api/collections/:c/records, GET/PATCH/DELETE /records/:id. */
export function recordRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const { s } = ctx;
  const col = (c: Context<AppEnv>) => getCollection(c.req.param("c") ?? "", ctx.collections);
  const slug = (c: Context<AppEnv>) => col(c).slug;
  const req = (c: Context<AppEnv>) => s.makeReq(ctx.store, c.get("user"));
  const body = async (c: Context<AppEnv>) => withDirectUploads(ctx, c.get("user"), col(c), await readBody(c, col(c)));

  app.get(`${BASE}/records`, async (c) => {
    const q = c.req.query();
    const out = await s.find({
      collection: slug(c),
      req: req(c),
      filter: q.filter || undefined,
      sort: q.sort || undefined,
      page: int(q.page, 1),
      perPage: Math.min(int(q.perPage, 30), 1000),
      ...shape(c),
      count: q.count || undefined,
      requestInfo: { query: q, headers: requestHeaders(c) },
      skipTotal: truthy(q.skipTotal),
    });
    return c.json(out);
  });
  app.get(`${BASE}/records/:id`, async (c) => {
    const count = c.req.query("count") || undefined;
    return c.json(await s.findById({ collection: slug(c), req: req(c), id: c.req.param("id"), ...shape(c), count }));
  });
  app.post(`${BASE}/records`, async (c) => {
    const doc = await s.create({ collection: slug(c), req: req(c), data: await body(c), ...shape(c) });
    return c.json(doc);
  });
  app.patch(`${BASE}/records/:id`, async (c) => {
    const doc = await s.update({
      collection: slug(c),
      req: req(c),
      id: c.req.param("id"),
      data: await body(c),
      ...shape(c),
    });
    return c.json(doc);
  });
  app.delete(`${BASE}/records/:id`, async (c) => {
    await s.remove({ collection: slug(c), req: req(c), id: c.req.param("id") });
    return c.body(null, 204);
  });
  // Not PocketBase's: on the collection it answers these methods with a 404.
  app.put(`${BASE}/records`, async (c) => {
    const by = c.req.query("by") ?? "";
    return c.json(await s.upsert({ collection: slug(c), req: req(c), by, data: await body(c), ...shape(c) }));
  });
  const many = (c: Context<AppEnv>) => {
    const query = c.req.query();
    // A limit that is not a number must not fall back to "as many as allowed": NaN is refused further in.
    const limit = query.limit === undefined ? undefined : digits(query.limit) ?? NaN;
    const requestInfo = { method: c.req.method, query, headers: requestHeaders(c) };
    return { collection: slug(c), req: req(c), filter: query.filter, limit, requestInfo };
  };
  app.patch(`${BASE}/records`, async (c) => {
    return c.json(await s.updateWhere({ ...many(c), data: await body(c) }));
  });
  app.delete(`${BASE}/records`, async (c) => c.json(await s.removeWhere(many(c))));
}

/**
 * The auth response record: read as its own owner so afterRead hooks (virtual permissoes) see the right principal.
 * Honours ?expand and ?fields like PB does on every auth response (the front logs in with expand=cargo).
 */
export function ownRecord(ctx: Ctx, col: CollectionConfig, id: string, c?: Context<AppEnv>): Promise<Doc> {
  const self = { id, collection: col.slug, record: { id } as Doc };
  return ctx.s.findById({
    collection: col.slug,
    req: ctx.s.makeReq(ctx.store, self),
    id,
    overrideAccess: true,
    ...(c && shape(c)),
  });
}

/** auth-with-password, request-otp, auth-with-otp, auth-refresh -> {token, record}. */
export function authRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const { s, db } = ctx;

  async function authResponse(c: Context<AppEnv>, col: CollectionConfig, id: string, token?: string) {
    const cred = s.credentials(db, col.slug, { id });
    if (!cred) throw badRequest("Failed to authenticate.");
    return c.json({ token: token ?? await s.signAuthToken(col.slug, cred), record: await ownRecord(ctx, col, id, c) });
  }

  app.post(`${BASE}/auth-with-password`, async (c) => {
    const col = authCollection(ctx, c.req.param("c") ?? "");
    const b = await readBody(c);
    const [identity, password] = [str(b.identity).trim(), str(b.password)];
    validate(
      { identity: identity ? null : required, password: password ? null : required },
      "Failed to authenticate.",
    );
    const cred = s.credentials(db, col.slug, { email: identity });
    // Same message for unknown email and wrong password so accounts can't be enumerated.
    // PB's dummy check: an unknown email costs what a wrong password costs, so the time tells nothing either.
    const ok = await s.verifyPassword(password, cred?.passwordHash || await dummyHash());
    if (!cred || !cred.passwordHash || !ok) {
      throw badRequest("Failed to authenticate.");
    }
    const res = await authResponse(c, col, cred.id);
    loginAlert(c, ctx, col, cred.id);
    return res;
  });

  app.post(`${BASE}/request-otp`, async (c) => {
    const col = authCollection(ctx, c.req.param("c") ?? "");
    if (!otpEnabled(col)) throw badRequest("The collection is not configured to allow OTP authentication.");
    const b = await readBody(c);
    const email = str(b.email).trim(), phone = str(b.phone).trim();
    // Not PB: a collection with auth.otp.phoneField also takes a phone. Without it the body is read as PB reads it.
    if (!email && phone && otpPhoneField(col)) {
      return c.json(await s.requestPhoneOtp(db, col.slug, phone, ctx.settings.meta, (e) => otpSendFailed(ctx, e)));
    }
    validate({ email: email ? null : required });
    return c.json(
      await s.requestOtp(db, ctx.mailer, col.slug, email, ctx.settings.meta, (e) => otpMailFailed(ctx, e)),
    );
  });

  app.post(`${BASE}/auth-with-otp`, async (c) => {
    const col = authCollection(ctx, c.req.param("c") ?? "");
    if (!otpEnabled(col)) throw badRequest("The collection is not configured to allow OTP authentication.");
    const b = await readBody(c);
    const [otpId, password] = [str(b.otpId), str(b.password)];
    if (!otpId || !password) throw badRequest("Failed to authenticate.");
    const doc = await s.verifyOtp(db, col.slug, otpId, password);
    const res = await authResponse(c, col, doc.id);
    loginAlert(c, ctx, col, doc.id);
    return res;
  });

  app.post(`${BASE}/auth-refresh`, (c) => {
    const col = authCollection(ctx, c.req.param("c") ?? "");
    const user = c.get("user");
    if (!user) throw unauthorized();
    if (user.collection !== col.slug) throw forbidden("The request requires valid record authorization token.");
    // Impersonate's static tokens are not refreshable: PB hands the same token back.
    const token = tokenFromHeader(c.req.header("Authorization"))!;
    return authResponse(c, col, user.id, tokenClaims(token).refreshable ? undefined : token);
  });
}

/** GET /api/realtime (SSE) and POST /api/realtime (set subscriptions), as in PB. */
export function realtimeRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  const rt = ctx.realtime;
  // No request.signal: Deno aborts it once the response starts; the stream's cancel() is the disconnect signal.
  app.get("/api/realtime", (c) => rt.connect(clientIp(c)));

  app.post("/api/realtime", async (c) => {
    let b: unknown;
    try {
      b = await c.req.json();
    } catch {
      throw badRequest();
    }
    const form = (b && typeof b === "object" && !Array.isArray(b) ? b : {}) as Record<string, unknown>;
    const clientId = str(form.clientId);
    const subs = Array.isArray(form.subscriptions) ? form.subscriptions : form.subscriptions == null ? [] : null;
    validate({
      clientId: !clientId
        ? required
        : clientId.length > 255
        ? { code: "validation_length_out_of_range", message: "The length must be between 1 and 255." }
        : null,
      subscriptions: !subs || subs.some((s) => typeof s !== "string")
        ? { code: "validation_invalid_value", message: "Must be a list of strings." }
        : subs.length > 1000
        ? { code: "validation_length_too_long", message: "The length must be no more than 1000." }
        : null,
    }, "Something went wrong while processing your request.");

    const client = rt.clients.get(clientId);
    if (!client) throw notFound("Missing or invalid client id.");
    // app.request in tests has no connection, so no IP to check.
    if (client.ip !== "" && client.ip !== clientIp(c)) throw badRequest("Invalid realtime client.");
    const auth = c.get("user");
    if (client.auth && !isSameAuth(client.auth, auth)) {
      throw forbidden("The current and the previous request authorization don't match.");
    }
    await rt.subscribe(client, auth, subs as string[]);
    return c.body(null, 204);
  });
}

/** GET /api/health, PB health: superusers also get canBackup, realIP and possibleProxyHeader. */
export function healthRoutes(app: Hono<AppEnv>): void {
  app.get("/api/health", (c) => {
    let data: Record<string, unknown> = {};
    if (c.get("user")?.collection === "_superusers") {
      const proxy = ["CF-Connecting-IP", "Fly-Client-IP", "X-Forwarded-For"].find((h) => c.req.header(h));
      // Keys come out sorted.
      data = { canBackup: true, possibleProxyHeader: proxy ?? "", realIP: clientIp(c) };
    }
    return c.json({ message: "API is healthy.", code: 200, data });
  });
}

/** PB e.RealIP without trusted proxy headers: the connection's remote address, which Deno.serve hands Hono as env. */
export function clientIp(c: Context<AppEnv>): string {
  return (c.env as { remoteAddr?: { hostname?: string } } | undefined)?.remoteAddr?.hostname ?? "";
}
