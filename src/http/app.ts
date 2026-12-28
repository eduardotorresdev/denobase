import type { DatabaseSync } from "node:sqlite";
import { syncExternalCommits } from "../core/coherence.ts";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import type { Mailer } from "../auth/mailer.ts";
import type { AuthUser, CollectionConfig } from "../core/types.ts";
import { ApiError } from "../core/errors.ts";
import type { Services } from "./services.ts";
import { authRoutes, healthRoutes, realtimeRoutes, recordRoutes } from "./routes.ts";
import { readRoutes } from "./reads.ts";
import type { Realtime } from "../realtime/mod.ts";
import type { Settings } from "../settings/mod.ts";
import { batchRoutes } from "./batch.ts";
import { RateLimits } from "./rate_limit.ts";
import { guestRoutes } from "./guests.ts";
import { authFlowRoutes } from "./auth_flows.ts";
import { fileRoutes } from "./files.ts";
import { directUploadRoutes } from "./direct_upload.ts";
import { settingsRoutes } from "./settings.ts";
import { activityLogger, logsRoutes } from "./logs.ts";
import type { Logs } from "../logs/mod.ts";
import type { Queue } from "../queue/queue.ts";
import { cronRoutes } from "./crons.ts";
import { queueRoutes } from "./queue.ts";
import { serviceRoutes } from "./services_admin.ts";
import type { ServiceManager } from "../services/manager.ts";
import type { Backups } from "../backups/mod.ts";
import { backupRoutes } from "./backups.ts";
import type { FilesMigrations } from "../files/migrate.ts";
import { filesMigrationRoutes } from "./files_migration.ts";
import { s3CheckRoutes } from "./s3_check.ts";
import { withSpoolScope } from "../files/spool.ts";
import { collectionRoutes } from "./collections.ts";
import type { UiSource } from "./ui_source.ts";
import { adminUiRoutes } from "./admin_ui.ts";
import { dashboardRoutes } from "./dashboard.ts";
import type { Store } from "../store/mod.ts";
import type { McpHost } from "../mcp/host.ts";
import { audienceAllows, mcpRoutes } from "../mcp/http.ts";
import { oauthRoutes } from "../oauth/mod.ts";
import type { Spans } from "../telemetry/store.ts";
import type { Issues } from "../issues/mod.ts";
import { issueRoutes } from "../issues/http.ts";
import type { Tracer } from "../telemetry/tracer.ts";
import { ADMIN_UI_HEADER, isTraced, routeOf, tracingMiddleware } from "../telemetry/instrument/http.ts";
import type { RequestStats } from "../telemetry/requests.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { traceRoutes } from "./traces.ts";
import type { PathRedactor } from "./redact_path.ts";
import { compress } from "./compress.ts";

export type AppEnv = { Variables: { user: AuthUser | null } };

/** What routes see of the App, resolved so they never re-check optionals. */
export interface Ctx {
  db: DatabaseSync;
  store: Store;
  mailer: Mailer;
  collections: CollectionConfig[];
  s: Services;
  realtime: Realtime;
  settings: Settings;
  /** Called after PATCH /api/settings saved new values (crons reload the backup schedule). */
  onSettingsChange: ((s: Settings) => void)[];
  logs: Logs;
  tracer: Tracer;
  traces: Spans;
  /** Unexpected errors, grouped (_issues in the auxiliary db). */
  issues: Issues;
  /** Request counts per hour for the admin home (_requests_hourly in the auxiliary db). */
  requests: RequestStats;
  queue: Queue;
  /** The long services (read late: the manager is built after the queue). */
  services: () => ServiceManager;
  /** null without a pb_data dir: the backups API then answers PB's filesystem error. */
  backups: Backups | null;
  filesMigration: FilesMigrations;
  /** Admin UI to serve at /_/; unset, there is no UI. */
  adminUi?: UiSource;
  /** The app's MCP (POST /api/mcp); its registry is app.mcp. */
  mcp: McpHost;
  /** Paths with a credential in a segment, masked in the activity log and the request span (app.redactPath). */
  redactor: PathRedactor;
  /** Gzips JSON answers (AppOptions.compress). */
  compress?: boolean;
}

const SIGN_IN = /^\/api\/collections\/[^/]+\/auth-with-(password|otp)$/;

/**
 * Feeds the admin home's request counts. The paths tracing skips (the admin UI, its own dashboard reads, health,
 * realtime) stay out too, and so do the admin UI's own calls (ADMIN_UI_HEADER), so using the panel never shows up in
 * the figures it draws.
 */
function requestStats(stats: RequestStats): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!isTraced(c.req.path) || c.req.header(ADMIN_UI_HEADER)) return await next();
    const started = performance.now();
    try {
      await next();
    } finally {
      const status = c.res.status;
      stats.record(status, performance.now() - started, status === 400 && SIGN_IN.test(c.req.path));
    }
  };
}

/** PB accepts both "Bearer x" and a raw token in Authorization. */
export function tokenFromHeader(h: string | undefined): string | null {
  if (!h) return null;
  const t = h.startsWith("Bearer ") ? h.slice(7) : h;
  return t.trim() || null;
}

/** DENOBASE_ORIGINS as a list, or "*" (PB's default) when unset or empty. */
export function corsOrigins(raw = Deno.env.get("DENOBASE_ORIGINS") ?? ""): string | string[] {
  const list = raw.split(",").map((o) => o.trim()).filter(Boolean);
  return list.length === 0 || list.includes("*") ? "*" : list;
}

/** Hono app over the App's parts: auth middleware (Bearer/raw token), ApiError -> PB JSON, routes. */
export function createHttp(ctx: Ctx): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // First, so the activity log and every handler run inside the request's root span.
  app.use(
    "*",
    tracingMiddleware(ctx.tracer, {
      authId: () => ctx.settings.logs.logAuthId,
      user: (c) => c.get("user"),
      redactPath: (path) => ctx.redactor.redact(path),
    }),
  );
  // PB's CORS middleware: every origin by default (`--origins`), so a front on another port or host can call the
  // API; DENOBASE_ORIGINS narrows it to a comma-separated list. Preflights answer here, before auth and routes.
  app.use("*", cors({ origin: corsOrigins(), maxAge: 86400 }));
  if (ctx.compress) app.use("*", compress());
  // A request is an entry point: what another thread committed since the last one invalidates this thread's caches.
  app.use("*", async (_c, next) => {
    syncExternalCommits(ctx.db);
    await next();
  });
  app.use("*", requestStats(ctx.requests));
  app.use("*", activityLogger(ctx));
  // Multipart uploads spool to temp files for the request; they go when it ends, stored or not.
  app.use("*", (_c, next) => withSpoolScope(next));
  // Invalid tokens resolve to guest like PB; endpoints that need auth answer 401 themselves. So does a token minted
  // for another audience (app.mcp.token): it only opens /api/mcp.
  app.use("*", async (c, next) => {
    const token = tokenFromHeader(c.req.header("Authorization"));
    const scoped = token && !audienceAllows(token, c.req.path);
    // Its own span, so the token check (user lookup + HMAC) is visible apart from the handler in the waterfall.
    c.set(
      "user",
      token && !scoped ? await traced("auth.verify", {}, () => ctx.s.verifyAuthToken(ctx.db, token)) : null,
    );
    await next();
  });
  // After the token check: rules tell guests from signed-in users, and superusers are never limited.
  const limits = new RateLimits(ctx);
  app.use("*", limits.middleware);
  app.onError((err, c) => {
    const e = err instanceof ApiError ? err : new ApiError(500, "Something went wrong while processing your request.");
    if (!(err instanceof ApiError)) console.error(err);
    if (e.status === 500) ctx.issues.record(err, `${c.req.method} ${routeOf(c) ?? ""}`.trim());
    return c.json(e.toJSON(), e.status as 400);
  });
  app.notFound((c) => c.json(new ApiError(404, "The requested resource wasn't found.").toJSON(), 404));
  recordRoutes(app, ctx);
  readRoutes(app, ctx, limits);
  authRoutes(app, ctx);
  authFlowRoutes(app, ctx);
  guestRoutes(app, ctx);
  realtimeRoutes(app, ctx);
  healthRoutes(app);
  batchRoutes(app, ctx, limits);
  fileRoutes(app, ctx);
  directUploadRoutes(app, ctx);
  settingsRoutes(app, ctx);
  logsRoutes(app, ctx);
  traceRoutes(app, ctx);
  cronRoutes(app, ctx);
  queueRoutes(app, ctx);
  serviceRoutes(app, ctx);
  backupRoutes(app, ctx);
  filesMigrationRoutes(app, ctx);
  s3CheckRoutes(app, ctx);
  collectionRoutes(app, ctx);
  dashboardRoutes(app, ctx);
  issueRoutes(app, ctx);
  // /oauth/* lives outside /api: its endpoints authenticate clients and browsers themselves, never by Bearer.
  mcpRoutes(app, ctx, oauthRoutes(app, ctx));
  if (ctx.adminUi) adminUiRoutes(app, ctx.adminUi);
  return app;
}
