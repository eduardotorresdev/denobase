import type { DatabaseSync } from "node:sqlite";
import { deleteExpiredOtps } from "../auth/otp.ts";
import { Logs } from "../logs/mod.ts";
import { cleanupOAuth } from "../oauth/tables.ts";
import { cleanupNodes } from "../queue/nodes.ts";
import type { Queue } from "../queue/queue.ts";
import type { JobCtx } from "../queue/types.ts";
import { RequestStats } from "../telemetry/requests.ts";
import { MAX_SPAN_ROWS, Spans } from "../telemetry/store.ts";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

type Task = (dbs: { db: DatabaseSync; aux: DatabaseSync }, ctx: JobCtx) => unknown;

/**
 * PB's own maintenance jobs, and ours. Each is a normal job of the queue under its PB id, scheduled under the same id,
 * on the connections of the process that runs it. A setting is read at each run: a change applies from the next one.
 * The WAL checkpoints are not jobs: the serve's scheduler runs them itself (§5), so they keep the WAL bounded with no
 * worker alive.
 */
const JOBS: [id: string, cron: string, task: Task][] = [
  ["__pbLogsCleanup__", "0 */6 * * *", async ({ aux }, { settings }) => {
    if (settings.logs.maxDays > 0) await new Logs(aux).deleteOlderThan(daysAgo(settings.logs.maxDays));
  }],
  ["__denobaseTracesCleanup__", "0 * * * *", async ({ aux }, { settings }) => {
    const spans = new Spans(aux);
    if (settings.traces.maxDays > 0) await spans.deleteOlderThan(daysAgo(settings.traces.maxDays));
    await spans.trimTo(MAX_SPAN_ROWS);
    // The home's request counts compare a day with the one before; a week covers that with room to spare.
    new RequestStats(aux).deleteOlderThan(daysAgo(7));
  }],
  ["__pbDBOptimize__", "0 0 * * *", ({ db, aux }) => {
    // analysis_limit bounds the ANALYZE optimize may run to a sample: unbounded, it holds the write lock for
    // seconds on a big table, and every other thread's writer waits on it.
    for (const c of [db, aux]) c.exec("PRAGMA analysis_limit = 400; PRAGMA optimize;");
  }],
  ["__pbOTPCleanup__", "0 * * * *", ({ db }) => deleteExpiredOtps(db)],
  ["__denobaseOAuthCleanup__", "30 * * * *", ({ db }) => cleanupOAuth(db)],
  ["__denobaseQueueCleanup__", "15 * * * *", async ({ aux }, ctx) => {
    const removed = await ctx.app.queue.cleanup();
    cleanupNodes(aux, Date.now());
    ctx.record({ "queue.removed": removed });
  }],
];

export function systemJobs(queue: Queue): void {
  for (const [id, cron, task] of JOBS) {
    queue.define(id, async (ctx) => {
      await ctx.fence();
      await task({ db: ctx.internalDb("data"), aux: ctx.internalDb("aux") }, ctx);
    }, { maxAttempts: 1 });
    queue.schedule(id, cron, id);
  }
}
