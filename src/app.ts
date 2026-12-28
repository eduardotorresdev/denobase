import type { DatabaseSync } from "node:sqlite";
import { ensureMathFunctions, openDb } from "./core/db.ts";
import { Logs, LOGS_EVERY_MS } from "./logs/mod.ts";
import { RequestStats } from "./telemetry/requests.ts";
import { Spans } from "./telemetry/store.ts";
import { Tracer, TRACES_EVERY_MS } from "./telemetry/tracer.ts";
import type { Attrs } from "./telemetry/span.ts";
import { systemJobs } from "./cron/mod.ts";
import { Issues, ISSUES_EVERY_MS } from "./issues/mod.ts";
import { askDigest, issueJobs } from "./issues/jobs.ts";
import { autoBackups, backupJobs, Backups } from "./backups/mod.ts";
import type { Hono } from "hono";
import { type Mailer, mailerFromEnv } from "./auth/mailer.ts";
import { offloadPasswords } from "./auth/bcrypt_thread.ts";
import type { CollectionConfig } from "./core/types.ts";
import { collections as registry } from "./core/registry.ts";
import { type AppEnv, createHttp, type Ctx } from "./http/app.ts";
import { defaultServices, type Services } from "./http/services.ts";
import { Realtime } from "./realtime/mod.ts";
import { createStore, type Store } from "./store/mod.ts";
import { type BlobStore, MemoryStorage } from "./files/storage.ts";
import { CurrentStorage } from "./files/current.ts";
import { FilesMigrations } from "./files/migrate.ts";
import { FILES_MIGRATION_JOB, filesMigrationJob } from "./files/tasks/migrate.ts";
import { loadSettings, resolveSettings, type Settings, type SettingsPatch } from "./settings/mod.ts";
import { bundledUi, diskUi } from "./http/ui_source.ts";
import { McpHost } from "./mcp/host.ts";
import { PathRedactor } from "./http/redact_path.ts";
import { Queue, type QueueOptions } from "./queue/queue.ts";
import { ServiceManager } from "./services/manager.ts";
import { ensureServiceTables } from "./services/table.ts";
import { setAmbientApp } from "./services/handle.ts";
import { runningJob } from "./queue/context.ts";
import { ensureJobsTable } from "./queue/table.ts";
import { ensureNodeTables } from "./queue/nodes.ts";
import { onExternalCommit, syncExternalCommits } from "./core/coherence.ts";
import { Reader } from "./sql/reader.ts";
import { shareRecordEvents } from "./engine/bus.ts";
import { dbPath } from "./workers/mod.ts";
import type { Mcp, McpOptions } from "./mcp/types.ts";

export interface AppOptions {
  db: DatabaseSync;
  /** Defaults to mailerFromEnv(). */
  mailer?: Mailer;
  /** Defaults to every registered collection. */
  collections?: CollectionConfig[];
  /** Overrides for route tests; production uses the real engine and auth. */
  services?: Partial<Services>;
  /** Where record files live; defaults to memory (serve passes pb_data/storage on disk). */
  storage?: BlobStore;
  /** PB's auxiliary db (logs); defaults to memory (serve passes pb_data/auxiliary.db). */
  auxDb?: DatabaseSync;
  /** pb_data on disk: enables backups (zips of the dbs and storage/ kept in <dataDir>/backups). */
  dataDir?: string;
  /** After a restore swapped pb_data; serve exits so the supervisor restarts on the restored files. */
  onRestored?: () => void;
  /** Admin UI served at /_/: defaults to the bundled denobase/ui; false turns it off. */
  adminUiDir?: string | false;
  /** PB settings; anything left out keeps PB's default (batch is off unless enabled). */
  settings?: SettingsPatch;
  /** The native MCP server (POST /api/mcp, `mcp` CLI command); on by default. */
  mcp?: McpOptions;
  /**
   * The module that sets the app up in every process (serve, worker executors, mcp): its default export
   * (defineSetup) defines jobs and schedules, registers hooks. A URL, since executors import it themselves.
   */
  setup?: URL | string;
  /** Which process this app is (createCli sets it): an executor or a worker never starts long services. */
  role?: AppRole;
  /** The queue's retention. */
  queue?: QueueOptions;
  /** Gzips JSON answers of 1 KB or more for clients that take it; on by default, off when a proxy already does it. */
  compress?: boolean;
}

export type AppRole = "app" | "serve" | "worker" | "executor" | "mcp";

/** A setup module's default export: what every process's app needs (jobs, schedules, hooks, services' handles). */
export type Setup = (app: App) => unknown;

/** Types a setup module's default export. */
export function defineSetup(fn: Setup): Setup {
  return fn;
}

const setupLoaded = new WeakSet<App>();

/** Imports app.setup and runs its default export on app, once. serve, worker executors and mcp call it. */
export async function loadSetup(app: App): Promise<void> {
  if (!app.setup || setupLoaded.has(app)) return;
  setupLoaded.add(app);
  const mod = await import(app.setup);
  if (typeof mod.default === "function") await (mod.default as Setup)(app);
  app.queue.checkDefinitions();
}

/**
 * The one instance a process runs (PB's app, shuri's create()): it owns the db and builds the store, the
 * realtime broker and the HTTP handler exactly once. Everything else receives it, or the part it needs:
 * hooks and access fns get the store as req.store, the CLI's beforeServe gets the app.
 */
export interface App {
  readonly db: DatabaseSync;
  readonly store: Store;
  readonly mailer: Mailer;
  readonly realtime: Realtime;
  readonly settings: Settings;
  readonly logs: Logs;
  /** Native tracing (settings.traces): spans, context, traced fetch; flushed on terminate(). */
  readonly tracer: Tracer;
  /** The stored traces (_spans in the auxiliary db): list, view, stats, truncate. */
  readonly traces: Spans;
  /** Unexpected errors grouped (_issues in the auxiliary db): `issues.alert(...)` says who hears about them. */
  readonly issues: Issues;
  /**
   * The one queue every background job goes through (_jobs, data db): define, schedule, enqueue, run, the admin's
   * actions. On a file db supervisors and executors run the jobs; in memory they run inline after the commit.
   */
  readonly queue: Queue;
  /** The long services this process provides (serve only): WhatsApp sessions, MQTT clients. See `service()`. */
  readonly services: ServiceManager;
  /** The setup module's URL (AppOptions.setup). */
  readonly setup?: string;
  readonly role: AppRole;
  readonly backups: Backups | null;
  /** Moving record files to the storage settings.s3 names now (job state in the auxiliary db). */
  readonly filesMigration: FilesMigrations;
  /** The Hono app, for mounting next to other routes and for app.http.request in tests. */
  readonly http: Hono<AppEnv>;
  /** Web-standard handler: Deno.serve(app.fetch). */
  readonly fetch: Hono<AppEnv>["fetch"];
  /** MCP extension API: tools, resources and prompts the consumer adds next to the built-ins. */
  readonly mcp: Mcp;
  /**
   * Registers a route pattern whose `:param` segments carry a credential (a webhook secret in its URL): the activity
   * log and the request span store those segments as `***`. Call it next to the route it protects.
   */
  redactPath(pattern: string): void;
  /** Registers fn to run on terminate() (PB OnTerminate): close sockets, flush queues. */
  onTerminate(fn: () => unknown): void;
  /** Runs every onTerminate fn once, in reverse registration order; a failing fn does not stop the others. */
  terminate(): Promise<void>;
}

export function createApp(opts: AppOptions): App {
  const { db } = opts;
  // A db the caller opened itself (not through openDb) still needs the SQL functions filters compile to (fold).
  ensureMathFunctions(db);
  // The store keeps one storage for its life; settings.s3 decides what is behind it (see the swap below).
  const files = new CurrentStorage(opts.storage ?? new MemoryStorage());
  const store = createStore(db, files);
  const mailer = opts.mailer ?? mailerFromEnv();
  const s: Services = { ...defaultServices, ...opts.services };
  const realtime = new Realtime(store, s);
  // PB keeps settings in the db: what was saved through the API wins over the code defaults.
  const settings = resolveSettings(opts.settings, loadSettings(db));
  const shared = dbPath(db);
  // Other threads on the same file (job worker, HTTP isolates): their record writes reach this thread's realtime and
  // remote listeners, and a settings change saved by one reaches the others.
  const stopSharing = shared ? shareRecordEvents(db, shared) : () => {};
  files.use(settings.s3);
  // PB builds its filesystem from settings.s3 on each use: a saved change applies to the next file operation.
  const onSettingsChange: ((s: Settings) => void)[] = [(s) => files.use(s.s3)];
  let settingsStamp = settingsUpdated(db);
  // The baseline: what was committed before this app existed is already in what it loaded.
  syncExternalCommits(db);
  const stopSettingsSync = onExternalCommit((changed) => {
    if (changed !== db) return;
    const stamp = settingsUpdated(db);
    if (stamp === settingsStamp) return;
    settingsStamp = stamp;
    Object.assign(settings, resolveSettings(opts.settings, loadSettings(db)));
    for (const fn of onSettingsChange) fn(settings);
  });
  const logs = new Logs(opts.auxDb ?? openDb(), opts.role === "serve" ? LOGS_EVERY_MS : 0);
  const traces = new Spans(logs.db);
  const requests = new RequestStats(logs.db);
  const tracer = new Tracer(traces, () => settings.traces, opts.role === "serve" ? TRACES_EVERY_MS : 0);
  const issues = new Issues(
    logs.db,
    opts.role === "serve" ? ISSUES_EVERY_MS : 0,
    (now, last) => askDigest(queue, now, last),
  );
  const role: AppRole = opts.role ?? "app";
  // Heavy reads leave the thread that serves requests; the other roles serve none.
  const reader = new Reader();
  if (role === "serve" || role === "app") { for (const d of [db, logs.db]) reader.attach(d); }
  ensureJobsTable(db);
  ensureNodeTables(logs.db);
  ensureServiceTables(logs.db);
  const queue = new Queue({ app: () => app, db, aux: logs.db, role: () => role }, opts.queue);
  const services = new ServiceManager({
    app: () => app,
    aux: () => logs.db,
    role: () => role,
    node: () => queue.nodeId,
    shared: () => queue.distributed && role !== "app",
    job: () => {
      const j = runningJob();
      return j ? { id: j.owner.id, calls: j.calls, signal: j.ctx.signal } : undefined;
    },
  });
  setAmbientApp(() => runningJob()?.ctx.app);
  const backups = opts.dataDir ? new Backups(opts.dataDir, db, logs.db, opts.onRestored ?? (() => {})) : null;
  const filesMigration = new FilesMigrations({
    aux: logs.db,
    data: db,
    storage: files,
    s3: () => settings.s3,
    launch: async (id) => {
      await queue.enqueue(FILES_MIGRATION_JOB, { id }, { dedupe: `files-migration:${id}` });
      if (!queue.distributed) await queue.drain();
    },
    owned: (id) =>
      !!db.prepare(`SELECT 1 FROM _jobs WHERE dedupe = ? AND status IN ('pending', 'running')`).get(
        `files-migration:${id}`,
      ),
  });
  filesMigrationJob(queue);
  systemJobs(queue);
  issueJobs(queue);
  // settings.backups.s3 picks where zips go, swapped on every settings change like the files storage.
  backups?.use(settings.backups.s3, settings.s3, settings.backups.includeAuxiliary);
  if (backups) {
    onSettingsChange.push((s) => backups.use(s.backups.s3, s.s3, s.backups.includeAuxiliary));
    backupJobs(queue, backups);
  }
  const reloadAutoBackups = autoBackups(queue, backups, settings);
  onSettingsChange.push(reloadAutoBackups);
  const mcp = new McpHost(opts.mcp);
  const redactor = new PathRedactor();
  mcp.useTracer({
    span: (name, attrs, fn) => tracer.span(name, attrs as Attrs, () => fn()),
    query: ({ limit, filter }) => Promise.resolve(traces.listTraces({ filter, perPage: limit })),
  });
  const parts = { db, store, mailer, realtime, settings, logs, tracer, traces, issues, queue, backups, filesMigration };
  const ctx: Ctx = {
    ...parts,
    collections: opts.collections ?? registry,
    s,
    onSettingsChange,
    requests,
    services: () => services,
    adminUi: opts.adminUiDir === false
      ? undefined
      : typeof opts.adminUiDir === "string"
      ? diskUi(opts.adminUiDir)
      : bundledUi(),
    mcp,
    redactor,
    compress: opts.compress ?? true,
  };
  const http = createHttp(ctx);
  const onTerminate: (() => unknown)[] = [];
  if (role === "serve") onTerminate.push(offloadPasswords());
  let terminated: Promise<void> | undefined;
  const terminate = () =>
    terminated ??= (async () => {
      queue.close();
      // Before the services: the running jobs end with their calls still answered.
      await queue.stopRuntime?.().catch((err) => console.error("queue stop:", err));
      await services.close();
      await mcp.close();
      stopSharing();
      stopSettingsSync();
      for (const fn of onTerminate.toReversed()) {
        try {
          await fn();
        } catch (err) {
          console.error("onTerminate:", err);
        }
      }
      // Before the drain: an open live connection is a request still in flight.
      realtime.close();
      // Roots still open (requests and jobs in flight) get DRAIN_MS to finish; what stays open after that is lost.
      await tracer.drain();
      await reader.close();
      requests.flush();
      await issues.close();
      logs.flush();
    })();
  const app: App = {
    ...parts,
    services,
    setup: opts.setup === undefined ? undefined : String(opts.setup),
    role,
    http,
    fetch: http.fetch,
    mcp,
    redactPath: (pattern) => redactor.add(pattern),
    onTerminate: (fn) => void onTerminate.push(fn),
    terminate,
  };
  mcp.attach(app, ctx);
  return app;
}

/** When the saved settings last changed ('' before the first save): a cheap read to tell a settings commit apart. */
function settingsUpdated(db: DatabaseSync): string {
  try {
    const row = db.prepare(`SELECT updated FROM _params WHERE id = 'settings'`).get() as
      | { updated: string }
      | undefined;
    return row?.updated ?? "";
  } catch {
    return "";
  }
}
