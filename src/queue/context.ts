import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import { ApiError } from "../core/errors.ts";
import { holdsTransaction, prepared, setBeginGuard, setCommitGuard, tx } from "../core/db.ts";
import { fence as fenceRow, type Owner } from "./table.ts";
import { installFetchGate } from "./fetch_gate.ts";
import type { JobCtx } from "./types.ts";

/** What the runtime keeps about the job the caller runs under (one per try). */
export interface RunningJob {
  ctx: JobCtx;
  owner: Owner;
  /** The data connection the fence renews on (the job's _jobs row is there). */
  db: DatabaseSync;
  /** Connections whose top-level transactions the fence guards: the job's data and auxiliary dbs. */
  guarded: Set<DatabaseSync>;
  /** Service calls made so far in this try, per idempotency hash: the k of `<hash>:<k>` (§17). */
  calls: Map<string, number>;
  /** Checked before the fence: false when the data dir was swapped by a restore (§16 N6). */
  sameFile: () => boolean;
  /** Aborts ctx.signal. */
  ac: AbortController;
  /** Aborted by a cancel only: what the gates interrupt with (a timed out job still reports over fetch). */
  stop: AbortController;
  /** Why it was canceled, once known. */
  canceled?: string;
  /** The try ended: a timer or a promise it left behind is outside any job for the gates. */
  done?: boolean;
}

const als = new AsyncLocalStorage<RunningJob>();

const here = { executor: false };
/** True in an executor subprocess (set before the setup loads). */
export function inExecutor(): boolean {
  return here.executor;
}
export function markExecutor(): void {
  here.executor = true;
}

export function runUnder<T>(job: RunningJob, fn: () => T): T {
  return als.run(job, fn);
}

export function runningJob(): RunningJob | undefined {
  return als.getStore();
}

/** The job the caller runs under (in an executor or inline); undefined in a request. */
export function currentJob(): JobCtx | undefined {
  return als.getStore()?.ctx;
}

export const leaseLost = () =>
  new ApiError(409, "This job run lost its lease: another run owns it now.", {}, "lease_lost");

/** The running job a gate answers to: none once its try ended. */
export function liveJob(): RunningJob | undefined {
  const job = als.getStore();
  return job?.done ? undefined : job;
}

export const jobCanceled = (reason: string) =>
  new ApiError(409, `This job was canceled: ${reason}`, {}, "job_canceled");

/**
 * Reads the row, not the signal: it holds from the moment the cancel was written. Refuses only for a cancel. On
 * finding one it aborts the signals, to stop whatever else the job is doing.
 */
export function assertNotCanceled(job: RunningJob): void {
  if (!job.canceled) {
    const row = prepared(job.db, `SELECT cancel FROM _jobs WHERE id = ?`).get(job.owner.id) as
      | { cancel: number }
      | undefined;
    if (row?.cancel) job.canceled = "asked from outside";
  }
  if (!job.canceled) return;
  const reason = new Error("canceled"); // the text the abort always had: error reporters filter on it
  job.ac.abort(reason);
  job.stop.abort(reason);
  throw jobCanceled(job.canceled);
}

/** Renews the lease and checks this run still owns the job; throws `job_canceled` or `lease_lost` otherwise. */
export function fenceNow(job: RunningJob): void {
  if (!job.canceled && job.sameFile() && fenceRow(job.db, job.owner, Date.now())) return;
  assertNotCanceled(job);
  throw leaseLost();
}

/**
 * The fence on every top-level transaction a job opens (§16 N3): the _jobs UPDATE runs inside the transaction when it
 * is on the data db (so the job's writes and the check commit together), right before the COMMIT of one on the
 * auxiliary db. Installed once per process.
 */
let installed = false;
export function installFence(): void {
  if (installed) return;
  installed = true;
  installFetchGate();
  setBeginGuard((db) => {
    const job = als.getStore();
    if (job && job.guarded.has(db) && db === job.db) fenceNow(job);
  });
  setCommitGuard(async (db) => {
    const job = als.getStore();
    if (!job || !job.guarded.has(db)) return;
    // Inside its own data transaction (an aux tx opened within it, R5) the bare statement joins that transaction:
    // queueing one would wait on the transaction that is waiting on us.
    if (db === job.db || holdsTransaction(job.db)) return fenceNow(job);
    // Another job of this executor may hold a transaction on the shared data connection: a bare statement would join
    // it, so the fence of an auxiliary-db transaction queues as one of its own.
    await tx(job.db, () => fenceNow(job));
  });
}
