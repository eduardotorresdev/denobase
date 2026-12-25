import type { Hono } from "hono";
import type { AppEnv, Ctx } from "./app.ts";
import { superuser } from "./guards.ts";
import { stamp } from "../core/time.ts";
import { selectRows } from "../sql/read.ts";
import { statsPayload } from "./stats.ts";
import { cronList } from "../backups/ops.ts";
import { goodSlot, scheduleDay, toRow } from "../queue/table.ts";
import type { JobRow } from "../queue/types.ts";

/**
 * The admin home's reads (Denobase-only; PB has no dashboard), one endpoint per card so a slow one never holds the
 * others: traffic, traces, jobs and the "needs attention" rules. All read rollups or a few indexed rows, and the
 * tracing and request counting skip /api/_denobase/*, so the home never shows up in its own figures.
 */
export function dashboardRoutes(app: Hono<AppEnv>, ctx: Ctx): void {
  app.use("/api/_denobase/*", superuser);
  app.get("/api/_denobase/stats", (c) => c.json(statsPayload(ctx)));
  app.get("/api/_denobase/traffic", (c) => c.json(cached(ctx, "traffic", () => ctx.requests.overview(new Date()))));
  app.get("/api/_denobase/traces", (c) => c.json(cached(ctx, "traces", () => tracesPayload(ctx))));
  app.get("/api/_denobase/jobs", async (c) => c.json(await jobsPayload(ctx)));
  app.get("/api/_denobase/attention", async (c) => c.json(await attentionPayload(ctx)));
}

/** Figures are recomputed at most once per TTL_MS however many tabs poll them. */
const TTL_MS = 15_000;
const caches = new WeakMap<object, Map<string, { at: number; value: unknown }>>();
function cached<T>(ctx: Ctx, key: string, fn: () => T): T {
  let m = caches.get(ctx);
  if (!m) caches.set(ctx, m = new Map());
  const hit = m.get(key);
  if (hit && performance.now() - hit.at < TTL_MS) return hit.value as T;
  const value = fn();
  m.set(key, { at: performance.now(), value });
  return value;
}

const DAY = 86_400_000;

export function tracesPayload(ctx: Ctx) {
  const now = new Date();
  const slowMs = ctx.settings.traces.slowMs;
  return { ...ctx.traces.overview(now), slowMs, problems: ctx.traces.problems(new Date(now.getTime() - DAY), slowMs) };
}

type Run = { status: "ok" | "error"; at: string; duration: number; traceId: string; job: string };
type CronRuns = { last: Run | null; runs24h: number | null; failed24h: number; lastFailure: Run | null };

const toRun = (j: JobRow): Run => ({
  status: j.status === "failed" ? "error" : "ok",
  at: stamp(new Date(j.started ?? j.created)),
  duration: j.finished && j.started ? j.finished - j.started : 0,
  traceId: j.traceId ?? "",
  job: j.id,
});

/**
 * A schedule's runs, from _jobs (§9): the last finished one, and the day's runs and failures, so a job that fails
 * now and then stays visible after a good run.
 */
function cronRuns(ctx: Ctx, id: string): CronRuns & { running: boolean; pending: boolean } {
  const db = ctx.db;
  const since = Date.now() - DAY;
  const day = scheduleDay(db, id, since);
  const last = (where: string): Run | null => {
    const row = db.prepare(`SELECT * FROM _jobs WHERE schedule = ? AND ${where} ORDER BY finished DESC LIMIT 1`).get(
      id,
    );
    return row ? toRun(toRow(row)) : null;
  };
  const active = db.prepare(
    `SELECT COALESCE(SUM(status = 'running'), 0) AS r, COALESCE(SUM(status = 'pending'), 0) AS p FROM _jobs
     WHERE schedule = ? AND status IN ('pending', 'running')`,
  ).get(id) as { r: number; p: number };
  const keepsAll = ctx.queue.retention.keepDone === undefined;
  const goodAt = keepsAll ? null : goodSlot(db, id);
  return {
    last: goodAt === null
      ? last("status IN ('done', 'failed')")
      : { status: "ok", at: stamp(new Date(goodAt)), duration: 0, traceId: "", job: "" },
    runs24h: keepsAll ? day.runs : null,
    failed24h: day.failed,
    lastFailure: day.failed ? last("status = 'failed'") : null,
    running: Number(active.r) > 0,
    pending: Number(active.p) > 0,
  };
}

type HourCount = { hour: string; n: number };
const total = (rows: HourCount[]) => rows.reduce((a, r) => a + Number(r.n), 0);

const AUTO_BACKUP = "__pbAutoBackup__";

export async function jobsPayload(ctx: Ctx) {
  const now = Date.now();
  const since = stamp(new Date(now - DAY));
  const crons = cronList(ctx.queue).map((j) => ({
    id: j.id,
    expression: j.expression,
    system: j.id.startsWith("__"),
    ...cronRuns(ctx, j.id),
  }));
  let backup: { key: string; size: number; modified: string } | null = null;
  if (ctx.backups) {
    try {
      backup = (await ctx.backups.list()).toSorted((a, b) => (a.modified < b.modified ? 1 : -1))[0] ?? null;
    } catch { /* storage unreachable: the card shows no backup rather than an error */ }
  }
  // Failed mail spans per hour of the last two days, by the (status, created) index: mail.send is usually a child
  // of a request or a cron run, so the root rollup does not have it.
  const mail = ctx.traces.db.prepare(
    `SELECT substr(created, 1, 13) AS hour, COUNT(*) AS n FROM "_spans"
     WHERE status = 2 AND created >= ? AND name = 'mail.send' GROUP BY hour`,
  ).all(stamp(new Date(now - 2 * DAY))) as HourCount[];
  const notifications = notificationsFailed(ctx, since);
  return {
    timezone: ctx.settings.meta.timezone || "UTC",
    crons,
    backup: {
      enabled: !!ctx.backups,
      cron: ctx.settings.backups.cron,
      last: backup,
      lastRun: crons.find((j) => j.id === AUTO_BACKUP)?.last ?? null,
    },
    mailFailed24h: total(mail.filter((r) => r.hour >= since.slice(0, 13))),
    // null when the app has no notifications table.
    notificationsFailed24h: notifications && total(notifications),
    failed: failedJobs(ctx, now, mail),
  };
}

/**
 * Work outside HTTP that failed (queue jobs, mail, notifications): this day against the one before, and per hour,
 * for the home's "Failed jobs" figure, which the request figures do not cover.
 */
function failedJobs(ctx: Ctx, now: number, mail: HourCount[]) {
  const mid = stamp(new Date(now - DAY)).slice(0, 13);
  // Jobs of the queue (§9): what failed for good, by the hour it ended; the same count as the Queue page's failed tab.
  const jobs = ctx.db.prepare(
    `SELECT strftime('%Y-%m-%d %H', finished / 1000, 'unixepoch') AS hour, COUNT(*) AS n FROM _jobs
     WHERE status = 'failed' AND finished >= ? GROUP BY hour`,
  ).all(now - 2 * DAY) as HourCount[];
  const all = [...jobs, ...mail, ...notificationsFailed(ctx, stamp(new Date(now - 2 * DAY))) ?? []];
  const current = all.filter((r) => r.hour >= mid);
  return {
    current: total(current),
    previous: total(all) - total(current),
    hours: [...Map.groupBy(current, (r) => r.hour)].map(([h, rows]) => ({
      date: `${h}:00:00.000Z`,
      failed: total(rows),
    })),
  };
}

/** Failed notifications since then, per hour, or null when the app has no notifications table. */
function notificationsFailed(ctx: Ctx, since: string): HourCount[] | null {
  const table = ctx.db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_notifications'`).get();
  if (!table) return null;
  return selectRows<HourCount>(
    ctx.db,
    `SELECT substr(created, 1, 13) AS hour, COUNT(*) AS n FROM "_notifications"
     WHERE status = 'failed' AND created >= ? GROUP BY hour`,
    [since],
  );
}

export interface AttentionItem {
  id: string;
  severity: "error" | "warning";
  title: string;
  detail?: string;
  at?: string;
  /** Where to act; none for a notice with nothing to open. */
  href?: string;
}

/** Thresholds of the attention rules. */
export const ATTENTION = {
  minRequests: 20,
  errorRate: 0.01,
  p95Ratio: 2,
  resourcePct: 90,
  failedSignIns: 10,
  backupMaxAgeMs: 2 * DAY,
  restartWindowSec: 300,
};

/** What a superuser should act on now; an empty list is "all systems normal". */
export async function attentionPayload(ctx: Ctx): Promise<{ checked: string; items: AttentionItem[] }> {
  const items: AttentionItem[] = [];
  const jobs = await jobsPayload(ctx);
  for (const j of jobs.crons) {
    if (!j.lastFailure) continue;
    // Listed while any run of the day failed: an error while the last run failed, a warning once it recovered.
    const failing = j.last?.status === "error";
    const runs = j.runs24h === null
      ? `${count(j.failed24h, "failure")} in 24h`
      : `${j.failed24h} of ${count(j.runs24h, "run")} in 24h`;
    items.push({
      id: `cron:${j.id}`,
      severity: failing ? "error" : "warning",
      title: `${j.id} failed ${j.failed24h}${j.runs24h === null ? "" : `/${j.runs24h}`}`,
      detail: failing ? `Last run failed · ${runs}` : `Recovered · ${runs}`,
      at: j.lastFailure.at,
      href: j.lastFailure.traceId ? `#/traces/${j.lastFailure.traceId}` : `#/queue/${j.lastFailure.job}`,
    });
  }
  if (jobs.backup.enabled) {
    const b = jobs.backup;
    if (b.lastRun?.status === "error") {
      items.push({
        id: "backup:failed",
        severity: "error",
        title: "Backup failed",
        at: b.lastRun.at,
        href: "#/backups",
      });
    } else if (!b.last) {
      items.push({ id: "backup:none", severity: "warning", title: "No backup", href: "#/backups" });
    } else if (Date.now() - new Date(b.last.modified).getTime() > ATTENTION.backupMaxAgeMs) {
      items.push({
        id: "backup:old",
        severity: "warning",
        title: "Backup older than 2d",
        at: b.last.modified,
        href: "#/backups",
      });
    }
  }
  if (jobs.mailFailed24h) {
    items.push({
      id: "mail:failed",
      severity: "error",
      title: `${count(jobs.mailFailed24h, "email")} failed`,
      href: `#/traces?filter=${encodeURIComponent('name="mail.send"&&status=2')}`,
    });
  }
  if (jobs.notificationsFailed24h) {
    items.push({
      id: "notifications:failed",
      severity: "error",
      title: `${count(jobs.notificationsFailed24h, "notification")} failed`,
      href: "#/notifications",
    });
  }
  const t = ctx.requests.overview(new Date());
  // The day first; the last hour only when the day as a whole is fine.
  for (const [id, suffix, w] of [["http:5xx", "", t.current], ["http:5xx-hour", " · 1h", t.lastHour]] as const) {
    if (w.total < ATTENTION.minRequests || w.e5xx / w.total <= ATTENTION.errorRate) continue;
    items.push({
      id,
      severity: "error",
      title: `${pct(w.e5xx / w.total)} 5xx${suffix}`,
      detail: `${w.e5xx} of ${w.total}`,
      href: `#/traces?filter=${encodeURIComponent("kind=1&&status=2")}`,
    });
    break;
  }
  const { current: c, previous: p } = t;
  if (
    c.p95 != null && p.p95 != null && c.total >= ATTENTION.minRequests && p.total >= ATTENTION.minRequests &&
    c.p95 > ATTENTION.p95Ratio * p.p95
  ) {
    items.push({
      id: "http:p95",
      severity: "warning",
      title: `p95 ${(c.p95 / p.p95).toFixed(1)}×`,
      detail: `${ms(c.p95)} against ${ms(p.p95)} the previous 24h`,
      href: "#/traces",
    });
  }
  if (t.lastHour.authFailed >= ATTENTION.failedSignIns) {
    items.push({
      id: "auth:failed",
      severity: "warning",
      title: `${t.lastHour.authFailed} failed sign-ins · 1h`,
      // Rejected sign-ins are kept as traces whatever the log level; the link opens them over the last hour.
      href: `#/traces?period=1h&filter=${
        encodeURIComponent('name~"auth-with-"&&attributes.http.response.status_code=400')
      }`,
    });
  }
  const s = statsPayload(ctx);
  // A fresh start is worth seeing: a crash loop otherwise looks like a healthy process.
  if (s.uptimeSec < ATTENTION.restartWindowSec) {
    const m = Math.floor(s.uptimeSec / 60);
    items.push({
      id: "host:restarted",
      severity: "warning",
      title: `Restarted ${m ? `${m}m` : "<1m"} ago`,
    });
  }
  if (s.memory?.total) {
    const used = ((s.memory.total - s.memory.available) / s.memory.total) * 100;
    if (used >= ATTENTION.resourcePct) {
      items.push({ id: "host:memory", severity: "warning", title: `Memory ${used.toFixed(0)}%` });
    }
  }
  // The 5-minute average: the 1-minute one crosses the line back and forth between refreshes and the strip blinks.
  const load5 = s.loadavg[1] ?? s.loadavg[0];
  if (load5 != null && s.cpus && (load5 / s.cpus) * 100 >= ATTENTION.resourcePct) {
    items.push({
      id: "host:load",
      severity: "warning",
      title: `CPU load ${load5.toFixed(1)} / ${s.cpus}`,
      detail: "5-minute load average / cores",
    });
  }
  items.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1));
  return { checked: stamp(new Date()), items };
}

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const pct = (x: number) => `${(x * 100).toFixed(x < 0.1 ? 1 : 0)}%`;
const ms = (v: number) => (v >= 1000 ? `${(v / 1000).toFixed(2)}s` : `${v.toFixed(v < 10 ? 1 : 0)}ms`);
