import type { DatabaseSync } from "node:sqlite";
import { deleteExpiredOtps } from "../auth/otp.ts";
import { Logs } from "../logs/mod.ts";
import { cleanDirectUploads } from "../files/direct.ts";
import { cleanupSendLog } from "../notifications/cleanup.ts";
import { cleanupOAuth } from "../oauth/tables.ts";
import { cleanupNodes } from "../queue/nodes.ts";
import type { Queue } from "../queue/queue.ts";
import type { JobCtx } from "../queue/types.ts";
import { expireRecords } from "./tasks/expire.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { RequestStats } from "../telemetry/requests.ts";
import { MAX_SPAN_ROWS, Spans } from "../telemetry/store.ts";

const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000);

type Task = (dbs: { db: DatabaseSync; aux: DatabaseSync }, ctx: JobCtx) => unknown;

/** Runs every step even when one fails, each in a span of its own, then fails the job with what went wrong. */
async function each(steps: Record<string, () => unknown>): Promise<void> {
  const errors: Error[] = [];
  for (const [name, step] of Object.entries(steps)) {
    try {
      await traced(`cleanup.${name}`, {}, async () => void await step());
    } catch (e) {
      errors.push(new Error(`${name}: ${(e as Error)?.message ?? e}`, { cause: e }));
    }
  }
  if (errors.length) throw new AggregateError(errors, errors.map((e) => e.message).join("; "));
}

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
  ["__pbDBOptimize__", "0 0 * * *", ({ db, aux }) => {
    // analysis_limit bounds the ANALYZE optimize may run to a sample: unbounded, it holds the write lock for
    // seconds on a big table, and every other thread's writer waits on it.
    for (const c of [db, aux]) c.exec("PRAGMA analysis_limit = 400; PRAGMA optimize;");
  }],
  ["__pbOTPCleanup__", "0 * * * *", ({ db }) => deleteExpiredOtps(db)],
  // Hourly for the row cap of the traces, which a busy day passes long before their age does.
  ["__denobaseCleanup__", "15 * * * *", (dbs, ctx) =>
    each({
      traces: async () => {
        const spans = new Spans(dbs.aux);
        const { maxDays } = ctx.settings.traces;
        if (maxDays > 0) await spans.deleteOlderThan(daysAgo(maxDays));
        await spans.trimTo(MAX_SPAN_ROWS);
        // The home's request counts compare a day with the one before; a week covers that with room to spare.
        new RequestStats(dbs.aux).deleteOlderThan(daysAgo(7));
      },
      oauth: () => cleanupOAuth(dbs.db),
      issues: () => ctx.app.issues.cleanup(),
      notifications: async () => {
        const { maxDays } = ctx.settings.notifications;
        if (maxDays > 0) await cleanupSendLog(dbs.db, daysAgo(maxDays));
      },
      queue: async () => {
        ctx.record({ "queue.removed": await ctx.app.queue.cleanup() });
        cleanupNodes(dbs.aux, Date.now());
      },
      expire: async () => ctx.record({ "expire.removed": await expireRecords(ctx.store, ctx.signal) }),
      uploads: async () => {
        ctx.record({ "files.uploads.removed": await cleanDirectUploads(ctx.store.storage) });
      },
    })],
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
