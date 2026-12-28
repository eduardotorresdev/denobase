import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { BACKUPS_KEY } from "../backups/auto.ts";
import { newId, prepared, txSync } from "../core/db.ts";
import type { DefineOptions, JobAttempt, JobErrorCode, JobRow, JobStatus, QueueName } from "./types.ts";

/**
 * _jobs, in the data db: an enqueue inside a store transaction commits or rolls back with it. Every statement is
 * here; the callers pick the connection (the store's for an enqueue, the supervisor's own for claim/beat/ack).
 */
export function ensureJobsTable(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _jobs (
      id TEXT PRIMARY KEY NOT NULL,
      queue TEXT NOT NULL,
      name TEXT NOT NULL,
      payload TEXT,
      result TEXT,
      status TEXT NOT NULL,
      error TEXT NOT NULL DEFAULT '',
      errorCode TEXT NOT NULL DEFAULT '',
      priority INTEGER NOT NULL DEFAULT 0,
      runAt INTEGER NOT NULL,
      expiresAt INTEGER,
      attempts INTEGER NOT NULL DEFAULT 0,
      maxAttempts INTEGER NOT NULL,
      backoffMs INTEGER NOT NULL,
      timeoutMs INTEGER NOT NULL,
      leaseMs INTEGER NOT NULL,
      leaseId TEXT,
      leaseUntil INTEGER,
      node TEXT,
      cancel INTEGER NOT NULL DEFAULT 0,
      requeues INTEGER NOT NULL DEFAULT 0,
      isolate INTEGER NOT NULL DEFAULT 0,
      history TEXT NOT NULL DEFAULT '[]',
      historyDropped INTEGER NOT NULL DEFAULT 0,
      schedule TEXT,
      dedupe TEXT,
      idem TEXT,
      sensitive INTEGER NOT NULL DEFAULT 0,
      traceparent TEXT,
      traceId TEXT,
      created INTEGER NOT NULL,
      started INTEGER,
      finished INTEGER,
      updated INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS _jobs_dedupe ON _jobs (dedupe) WHERE dedupe IS NOT NULL AND status IN ('pending', 'running');
    CREATE UNIQUE INDEX IF NOT EXISTS _jobs_idem ON _jobs (idem) WHERE idem IS NOT NULL;
    CREATE INDEX IF NOT EXISTS _jobs_claim ON _jobs (queue, status, priority, runAt);
    CREATE INDEX IF NOT EXISTS _jobs_next ON _jobs (queue, isolate, priority DESC, runAt) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS _jobs_due ON _jobs (queue, runAt) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS _jobs_deadline ON _jobs (queue, expiresAt) WHERE status = 'pending' AND expiresAt IS NOT NULL;
    CREATE INDEX IF NOT EXISTS _jobs_running ON _jobs (queue, leaseUntil) WHERE status = 'running';
    CREATE INDEX IF NOT EXISTS _jobs_schedule ON _jobs (schedule, created) WHERE schedule IS NOT NULL;
    CREATE INDEX IF NOT EXISTS _jobs_finished ON _jobs (status, finished);
    CREATE TABLE IF NOT EXISTS _queue_schedules (
      id TEXT PRIMARY KEY NOT NULL,
      lastSlot INTEGER NOT NULL DEFAULT 0,
      lastGood INTEGER NOT NULL DEFAULT 0
    );
  `);
  const cols = (db.prepare(`PRAGMA table_info(_jobs)`).all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes("historyDropped")) {
    db.exec(`ALTER TABLE _jobs ADD COLUMN historyDropped INTEGER NOT NULL DEFAULT 0`);
  }
  const slots = (db.prepare(`PRAGMA table_info(_queue_schedules)`).all() as { name: string }[]).map((c) => c.name);
  if (!slots.includes("lastGood")) {
    db.exec(`ALTER TABLE _queue_schedules ADD COLUMN lastGood INTEGER NOT NULL DEFAULT 0`);
  }
  // Every append to history goes through one cap: a job given back on each deploy, or retried for days, keeps its
  // newest HISTORY_MAX attempts and counts the ones it dropped.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS _jobs_history_cap AFTER UPDATE OF history ON _jobs
    WHEN json_array_length(NEW.history) > ${HISTORY_MAX}
    BEGIN
      UPDATE _jobs SET
        history = (SELECT json_group_array(json(value)) FROM (
          SELECT value FROM json_each(NEW.history) WHERE key >= json_array_length(NEW.history) - ${HISTORY_MAX}
          ORDER BY key)),
        historyDropped = historyDropped + json_array_length(NEW.history) - ${HISTORY_MAX}
      WHERE id = NEW.id;
    END;
  `);
}

/** Attempts kept per job; older ones are dropped and counted in historyDropped. */
export const HISTORY_MAX = 50;

const BOOL = new Set(["cancel", "isolate", "sensitive"]);
const JSON_COLS = new Set(["payload"]);

export function toRow(r: Record<string, unknown>): JobRow {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === "result") continue; // the column stays, unused: no migration
    if (BOOL.has(k)) out[k] = v === 1 || v === 1n;
    else if (JSON_COLS.has(k)) out[k] = v === null || v === undefined ? null : JSON.parse(String(v));
    else if (k === "history") out[k] = JSON.parse(String(v ?? "[]"));
    else if (typeof v === "bigint") out[k] = Number(v);
    else out[k] = v;
  }
  return out as unknown as JobRow;
}

export interface NewJob {
  queue: QueueName;
  name: string;
  payload?: unknown;
  priority?: number;
  runAt: number;
  expiresAt?: number | null;
  maxAttempts: number;
  backoffMs: number;
  timeoutMs: number;
  leaseMs: number;
  schedule?: string | null;
  dedupe?: string | null;
  idem?: string | null;
  sensitive?: boolean;
  traceparent?: string | null;
}

/** How a job runs, with the defaults in: what its definition says, or all of them for a job nobody here defined. */
export function jobDefaults(o: DefineOptions<never> = {}) {
  const queue: QueueName = o.queue ?? "normal";
  return {
    queue,
    maxAttempts: Math.max(1, o.maxAttempts ?? 3),
    backoffMs: o.backoffMs ?? 10_000,
    leaseMs: o.leaseMs ?? 60_000,
    timeoutMs: o.timeoutMs ?? (queue === "heavy" ? 6 * 3_600_000 : 15 * 60_000),
    sensitive: !!o.sensitive,
  };
}
export type JobDefaults = ReturnType<typeof jobDefaults>;

/** What a job's onDeath enqueues, but for the payload and the hour. */
export type OnDeath = Omit<NewJob, "payload" | "runAt">;
export type Deaths = (name: string) => OnDeath | undefined;

/** The ends no handler could report: an error it threw, a cancel and a retry are none of them. */
const DEATHS: JobErrorCode[] = ["crashed", "timeout", "lease_expired"];

function tellDeath(db: DatabaseSync, id: string, name: string, payload: string | null, now: number, deaths?: Deaths) {
  const next = deaths?.(name);
  if (!next) return;
  const dead = JSON.parse(payload ?? "null");
  // An object gets the dead job's id beside its fields; anything else would be mangled by a spread, so it goes whole.
  const plain = dead === null || (typeof dead === "object" && !Array.isArray(dead));
  insertJob(
    db,
    { ...next, payload: plain ? { ...dead, deadJob: id } : { payload: dead, deadJob: id }, runAt: now },
    now,
  );
}

const rowOf = (r: unknown): JobRow | null => (r ? toRow(r as Record<string, unknown>) : null);

/** Inserts a row; null, and nothing written, when another holds one of its unique keys. */
function insertRow(db: DatabaseSync, row: Record<string, SQLInputValue>): JobRow | null {
  const cols = Object.keys(row);
  return rowOf(
    prepared(
      db,
      `INSERT INTO _jobs (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})
       ON CONFLICT DO NOTHING RETURNING *`,
    ).get(...Object.values(row)),
  );
}

/**
 * Inserts a job; on a dedupe/idem conflict nothing is written and the job already there comes back (`created`
 * false), so an enqueue inside a caller's transaction never throws for it.
 */
export function insertJob(db: DatabaseSync, j: NewJob, now: number): { row: JobRow; created: boolean } {
  const { queue, name, runAt, maxAttempts, backoffMs, timeoutMs, leaseMs } = j;
  const row = insertRow(db, {
    id: newId(),
    queue,
    name,
    runAt,
    maxAttempts,
    backoffMs,
    timeoutMs,
    leaseMs,
    payload: j.payload === undefined ? null : JSON.stringify(j.payload),
    status: "pending",
    priority: j.priority ?? 0,
    expiresAt: j.expiresAt ?? null,
    schedule: j.schedule ?? null,
    dedupe: j.dedupe ?? null,
    idem: j.idem ?? null,
    sensitive: j.sensitive ? 1 : 0,
    traceparent: j.traceparent ?? null,
    created: now,
    updated: now,
  });
  if (row) return { row, created: true };
  const existing =
    (j.dedupe
      ? db.prepare(`SELECT * FROM _jobs WHERE dedupe = ? AND status IN ('pending', 'running')`).get(j.dedupe)
      : undefined) ?? (j.idem ? db.prepare(`SELECT * FROM _jobs WHERE idem = ?`).get(j.idem) : undefined);
  if (!existing) throw new Error("enqueue: conflict without a job to return");
  return { row: toRow(existing), created: false };
}

export function getJob(db: DatabaseSync, id: string): JobRow | null {
  return rowOf(db.prepare(`SELECT * FROM _jobs WHERE id = ?`).get(id));
}

/** What a claim may take: a queue, and the names this node can run. */
export interface ClaimFilter {
  /** The onDeath of the jobs the sweep ends. */
  deaths?: Deaths;
  queue: QueueName;
  /** Handler names (normal/heavy) or provided services (service). */
  names: string[];
  /** normal only: quarantined jobs (true) or the others (false). */
  isolate?: boolean;
}

const attempt = (a: Omit<JobAttempt, "n">) => JSON.stringify(a);

/**
 * The job a claim takes next. One branch per status, each on its own partial index: the pending one stops at the first
 * row of _jobs_next, already in claim order (`+runAt` keeps the planner off _jobs_due, which would read and sort every
 * due job).
 */
function nextJob(f: ClaimFilter, now: number): { sql: string; params: SQLInputValue[] } {
  const iso = f.queue === "normal" ? ` AND isolate = ${f.isolate ? 1 : 0}` : "";
  const mine = `queue = ? AND name IN (SELECT value FROM json_each(?))${iso}`;
  const names = JSON.stringify(f.names);
  return {
    sql: `SELECT id FROM (
            SELECT * FROM (
              SELECT id, priority, runAt FROM _jobs
              WHERE ${mine} AND status = 'pending' AND +runAt <= ? AND (expiresAt IS NULL OR expiresAt > ?)
              ORDER BY priority DESC, runAt LIMIT 1)
            UNION ALL
            SELECT id, priority, runAt FROM _jobs WHERE ${mine} AND status = 'running' AND leaseUntil < ? AND cancel = 0)
          ORDER BY priority DESC, runAt LIMIT 1`,
    params: [f.queue, names, now, now, f.queue, names, now],
  };
}

/**
 * Whether the queue holds anything a claim could take or its sweep could end, whoever can run it: three index seeks
 * and no write lock, so an idle poll costs nothing and jobs scheduled for later are never read.
 */
function stirring(db: DatabaseSync, queue: QueueName, now: number): boolean {
  const r = prepared(
    db,
    `SELECT EXISTS (SELECT 1 FROM _jobs WHERE queue = ? AND status = 'pending' AND runAt <= ?)
       OR EXISTS (SELECT 1 FROM _jobs WHERE queue = ? AND status = 'pending' AND expiresAt IS NOT NULL AND expiresAt <= ?)
       OR EXISTS (SELECT 1 FROM _jobs WHERE queue = ? AND status = 'running' AND leaseUntil < ?) AS yes`,
  ).get(queue, now, queue, now, queue, now) as { yes: number };
  return r.yes === 1;
}

/** Whether a claim with this filter would find a job now (the supervisor brings its executor up for it). */
export function claimable(db: DatabaseSync, f: ClaimFilter, now: number): boolean {
  if (!f.names.length || !stirring(db, f.queue, now)) return false;
  const { sql, params } = nextJob(f, now);
  return prepared(db, sql).get(...params) !== undefined;
}

/**
 * Makes terminal what can no longer be claimed, then takes the most urgent claimable job (or one whose lease
 * lapsed) under a fresh lease token. Runs in one BEGIN IMMEDIATE: SQLite serializes writers, so two nodes never take
 * the same job. Returns null when there is nothing to take.
 */
export function claimJob(db: DatabaseSync, f: ClaimFilter, node: string, now: number): JobRow | null {
  return f.names.length && stirring(db, f.queue, now) ? txSync(db, () => claimLocked(db, f, node, now)) : null;
}

/** claimJob's body, for a caller already inside a transaction (inline runs go through tx()). */
export function claimLocked(db: DatabaseSync, f: ClaimFilter, node: string, now: number): JobRow | null {
  if (!f.names.length) return null;
  sweep(db, f.queue, now, f.deaths);
  const { sql, params } = nextJob(f, now);
  return rowOf(
    prepared(
      db,
      `UPDATE _jobs SET status = 'running', leaseId = ?, node = ?, attempts = attempts + 1, leaseUntil = ? + leaseMs,
         started = ?, updated = ?, cancel = 0,
         -- A lapsed lease taken over: the lost try goes on the history, so the admin sees why it ran again.
         history = CASE WHEN status = 'running' THEN json_insert(history, '$[#]', json_object(
           'n', attempts, 'node', COALESCE(node, ''), 'start', COALESCE(started, 0), 'end', leaseUntil,
           'ok', json('false'), 'error', 'Its lease lapsed (the node stopped answering).', 'code', 'lease_expired'))
           ELSE history END
       WHERE id = (${sql})
       RETURNING *`,
    ).get(crypto.randomUUID(), node, now, now, now, ...params),
  );
}

/**
 * The terminal sweep a claim runs first: a pending job past its deadline is `expired`; a running one whose lease
 * lapsed with no try left is `lease_expired`, and one with a cancel asked ends `canceled`.
 */
export function sweep(db: DatabaseSync, queue: QueueName, now: number, deaths?: Deaths): void {
  prepared(
    db,
    `UPDATE _jobs SET status = 'failed', errorCode = 'expired', error = 'Its deadline passed before it started.',
       finished = ?, updated = ?
     WHERE queue = ? AND status = 'pending' AND expiresAt IS NOT NULL AND expiresAt <= ?`,
  ).run(now, now, queue, now);
  const gone = "Canceled; its lease lapsed.";
  prepared(
    db,
    `UPDATE _jobs SET status = 'canceled', errorCode = 'canceled_running', error = ?, finished = ?, updated = ?,
       leaseId = NULL, history = json_insert(history, '$[#]', json(?))
     WHERE queue = ? AND status = 'running' AND cancel = 1 AND leaseUntil < ?`,
  ).run(
    gone,
    now,
    now,
    attempt({ node: "", start: 0, end: now, ok: false, error: gone, code: "canceled_running" }),
    queue,
    now,
  );
  const lapsed = "Its lease lapsed on the last try.";
  const dead = prepared(
    db,
    `UPDATE _jobs SET status = 'failed', errorCode = 'lease_expired', error = ?, finished = ?, updated = ?,
       leaseId = NULL, history = json_insert(history, '$[#]', json(?))
     WHERE queue = ? AND status = 'running' AND leaseUntil < ? AND attempts >= maxAttempts
     RETURNING id, name, payload, cancel`,
  ).all(
    lapsed,
    now,
    now,
    attempt({ node: "", start: 0, end: now, ok: false, error: lapsed, code: "lease_expired" }),
    queue,
    now,
  ) as { id: string; name: string; payload: string | null; cancel: number }[];
  for (const d of dead) if (!d.cancel) tellDeath(db, d.id, d.name, d.payload, now, deaths);
}

export interface Owner {
  id: string;
  leaseId: string;
}

/** Renews the lease of a job this run owns; null when it lost it, else whether a cancel was asked. */
export function heartbeat(db: DatabaseSync, o: Owner, now: number): { cancel: boolean } | null {
  const r = prepared(
    db,
    `UPDATE _jobs SET leaseUntil = ? + leaseMs, updated = ? WHERE id = ? AND leaseId = ? AND status = 'running'
     RETURNING cancel`,
  ).get(now, now, o.id, o.leaseId) as { cancel: number } | undefined;
  return r ? { cancel: r.cancel === 1 } : null;
}

/** The fence (§16 N3): renews and checks in one step; false = this run no longer owns the job. */
export function fence(db: DatabaseSync, o: Owner, now: number): boolean {
  // A lapsed lease nobody took is still this run's: run inside its own write transaction (BEGIN IMMEDIATE), no claim
  // can take it meanwhile, so a transaction longer than the lease commits (S1). A takeover changes leaseId.
  return db.prepare(
    `UPDATE _jobs SET leaseUntil = ? + leaseMs, updated = ? WHERE id = ? AND leaseId = ? AND status = 'running' AND cancel = 0`,
  ).run(now, now, o.id, o.leaseId).changes > 0;
}

/** The running jobs with a cancel asked (the supervisor's quick look). */
export function canceledRunning(db: DatabaseSync): Set<string> {
  const rows = prepared(db, `SELECT id FROM _jobs WHERE status = 'running' AND cancel = 1`).all() as { id: string }[];
  return new Set(rows.map((r) => r.id));
}

export interface Outcome {
  node: string;
  start: number;
  traceId?: string;
}

export function ack(
  db: DatabaseSync,
  o: Owner,
  out: Outcome,
  now: number,
  keepDone?: number,
): boolean {
  // Done and dropped in one write: a crash in between would neither lose the mark nor run the job again.
  return txSync(db, () => {
    const set = "status = 'done', error = '', errorCode = '', finished = ?, isolate = 0";
    const owned = endTry(db, o, out, now, { ok: true, traceId: out.traceId }, set, now);
    if (owned && keepDone !== undefined) dropDone(db, keepDone);
    return owned;
  });
}

/**
 * Ends this run's try: `set` on the row, and the try on its history under its number. False, and nothing written,
 * when the run no longer owns the job.
 */
function endTry(
  db: DatabaseSync,
  o: Owner,
  out: Outcome,
  now: number,
  end: Pick<JobAttempt, "ok" | "error" | "code" | "traceId">,
  set: string,
  ...params: SQLInputValue[]
): boolean {
  return prepared(
    db,
    `UPDATE _jobs SET ${set}, updated = ?, leaseUntil = NULL, traceId = COALESCE(?, traceId),
       history = json_insert(history, '$[#]', json_set(json(?), '$.n', attempts))
     WHERE id = ? AND leaseId = ? AND status = 'running'`,
  ).run(
    ...params,
    now,
    end.traceId ?? null,
    attempt({ node: out.node, start: out.start, end: now, ...end }),
    o.id,
    o.leaseId,
  )
    .changes > 0;
}

/** Exported for its test to prove the plan of the very query that runs. */
export const DROP_DONE_SQL = `DELETE FROM _jobs WHERE id IN (
       SELECT id FROM _jobs WHERE status = 'done' AND idem IS NULL ORDER BY finished DESC LIMIT 500 OFFSET ?)
     RETURNING schedule, finished`;

/**
 * Keeps the newest `keepDone` done jobs of the whole queue, dropping at most 500 a time. A job with an idem stays:
 * the key lives on its row. It walks _jobs_finished from the newest, so the failed ones are never read. A dropped run
 * of a schedule leaves its time in lastGood (creating the row, for one run by hand before its first slot).
 */
function dropDone(db: DatabaseSync, keepDone: number): void {
  const dropped = prepared(db, DROP_DONE_SQL).all(keepDone) as { schedule: string | null; finished: number }[];
  for (const r of dropped) {
    if (r.schedule === null) continue;
    prepared(
      db,
      `INSERT INTO _queue_schedules (id, lastSlot, lastGood) VALUES (?, 0, ?)
       ON CONFLICT (id) DO UPDATE SET lastGood = max(lastGood, excluded.lastGood)`,
    ).run(r.schedule, r.finished);
  }
}

/**
 * A failed try. With tries left (never on the service queue) the job goes back to pending after its backoff;
 * otherwise it is failed with the error. `final` fails it whatever is left (an unknown job). A job with a cancel asked
 * never goes back: it ends `canceled`.
 */
export function nack(
  db: DatabaseSync,
  o: Owner,
  error: string,
  code: JobErrorCode,
  out: Outcome,
  now: number,
  opts: { final?: boolean; deaths?: Deaths } = {},
): boolean {
  const row = db.prepare(
    `SELECT attempts, maxAttempts, backoffMs, name, payload, cancel FROM _jobs WHERE id = ? AND leaseId = ?`,
  )
    .get(o.id, o.leaseId) as
      | {
        attempts: number;
        maxAttempts: number;
        backoffMs: number;
        name: string;
        payload: string | null;
        cancel: number;
      }
      | undefined;
  if (!row) return false;
  // Asked from outside (the row) or by the job itself (ctx.cancel, which only the code tells).
  const canceled = !!row.cancel || code === "canceled_running";
  if (canceled) code = "canceled_running";
  const end = { ok: false, error, code, traceId: out.traceId };
  const msg = error.slice(0, 4000);
  if (!opts.final && !canceled && row.attempts < row.maxAttempts) {
    const set = "status = 'pending', runAt = ?, error = ?, errorCode = ?, leaseId = NULL";
    return endTry(db, o, out, now, end, set, now + backoff(row.backoffMs, row.attempts), msg, code);
  }
  // The failure and its onDeath in one write: neither without the other.
  return txSync(db, () => {
    const set = "status = ?, error = ?, errorCode = ?, finished = ?, leaseId = NULL";
    const owned = endTry(db, o, out, now, end, set, canceled ? "canceled" : "failed", msg, code, now);
    if (owned && !row.cancel && DEATHS.includes(code)) tellDeath(db, o.id, row.name, row.payload, now, opts.deaths);
    return owned;
  });
}

/** Exponential with ±20% jitter, at most 1 h. */
export function backoff(base: number, attempts: number): number {
  const raw = Math.min(3_600_000, base * 2 ** Math.max(0, attempts - 1));
  return Math.round(raw * (0.8 + Math.random() * 0.4));
}

/** Teto de devoluções (§16 N5): past it a give-back spends a try. */
export const MAX_REQUEUES = 3;

/**
 * Gives a running job back with no try spent. `isolate` quarantines it: its next try runs in a process of its own.
 * `clean`: its node stopped cleanly (SIGTERM, restore, shutdown): a deploy is no poison, so it never counts toward
 * MAX_REQUEUES and is recorded as `stopped`. Otherwise its executor fell (killed, crashed): counted, and past the cap
 * the try is spent (a job that keeps bringing executors down).
 */
export function requeue(
  db: DatabaseSync,
  o: Owner,
  reason: string,
  out: Outcome,
  now: number,
  isolate: boolean,
  clean = false,
  deaths?: Deaths,
) {
  const row = db.prepare(`SELECT requeues, cancel FROM _jobs WHERE id = ? AND leaseId = ? AND status = 'running'`)
    .get(o.id, o.leaseId) as { requeues: number; cancel: number } | undefined;
  if (!row) return false;
  if (row.cancel) return nack(db, o, "Canceled.", "canceled_running", out, now);
  if (!clean && row.requeues >= MAX_REQUEUES) {
    db.prepare(`UPDATE _jobs SET isolate = ? WHERE id = ?`).run(isolate ? 1 : 0, o.id);
    return nack(db, o, reason, "crashed", out, now, { deaths });
  }
  return endTry(
    db,
    o,
    out,
    now,
    { ok: false, error: reason, code: clean ? "stopped" : "crashed" },
    "status = 'pending', attempts = attempts - 1, requeues = requeues + ?, isolate = ?, runAt = ?, leaseId = NULL",
    clean ? 0 : 1,
    isolate ? 1 : 0,
    now,
  );
}

// --- admin actions -------------------------------------------------------------------------------------------

export class Conflict extends Error {}

/** failed/canceled -> pending, from the first try again; 409 (Conflict) when its dedupe is taken by another. */
export function retryJob(db: DatabaseSync, id: string, now: number): JobRow | null {
  try {
    return rowOf(
      db.prepare(
        `UPDATE _jobs SET status = 'pending', attempts = 0, requeues = 0, isolate = 0, cancel = 0, runAt = ?, error = '',
         errorCode = '', finished = NULL, leaseId = NULL, leaseUntil = NULL, updated = ?,
         expiresAt = CASE WHEN expiresAt IS NOT NULL AND expiresAt <= ? THEN NULL ELSE expiresAt END
       WHERE id = ? AND status IN ('failed', 'canceled') RETURNING *`,
      ).get(now, now, now, id),
    );
  } catch (e) {
    if (/UNIQUE/i.test((e as Error).message)) {
      throw new Conflict("Another job with the same key is pending or running.");
    }
    throw e;
  }
}

/**
 * A waiting job leaves the queue: it never ran, so it has no history. A running one is told to stop and gives its
 * key back, so the next one can come in; `self` (a job enqueuing over its own key) only gives the key back. The
 * backups key stays until its holder ends: the process may still be writing the zip a restore would swap under it.
 */
function cancelWhere(db: DatabaseSync, column: "id" | "dedupe", value: string, now: number, self: string | null): void {
  prepared(db, `DELETE FROM _jobs WHERE ${column} = ? AND status = 'pending'`).run(value);
  prepared(
    db,
    `UPDATE _jobs SET dedupe = CASE WHEN dedupe = ? THEN dedupe END, cancel = CASE WHEN id IS ? THEN cancel ELSE 1 END, updated = ?
     WHERE ${column} = ? AND status = 'running'`,
  ).run(BACKUPS_KEY, self, now, value);
}

/** By ticket. An id is never reused, so it cannot hit a newer job. */
export function cancelById(db: DatabaseSync, id: string, now: number): void {
  cancelWhere(db, "id", id, now, null);
}

export function cancelByKey(db: DatabaseSync, dedupe: string, now: number, self: string | null = null): void {
  cancelWhere(db, "dedupe", dedupe, now, self);
}

export function removeJob(db: DatabaseSync, id: string): boolean | "running" {
  const j = getJob(db, id);
  if (!j) return false;
  if (j.status === "running") return "running";
  return db.prepare(`DELETE FROM _jobs WHERE id = ? AND status <> 'running'`).run(id).changes > 0;
}

// --- reads ---------------------------------------------------------------------------------------------------

export interface ListQuery {
  status?: JobStatus | "";
  queue?: QueueName | "";
  name?: string;
  schedule?: string;
  errorCode?: string;
  page?: number;
  perPage?: number;
}

function filtered(q: ListQuery): { where: string; params: SQLInputValue[] } {
  const on = (["status", "queue", "name", "schedule", "errorCode"] as const).filter((k) => q[k]);
  return { where: on.length ? `WHERE ${on.map((k) => `${k} = ?`).join(" AND ")}` : "", params: on.map((k) => q[k]!) };
}

export function listJobs(db: DatabaseSync, q: ListQuery) {
  const { where, params } = filtered(q);
  const perPage = Math.min(200, Math.max(1, q.perPage ?? 30));
  const page = Math.max(1, q.page ?? 1);
  // Pending in claim order; the others newest first.
  const order = q.status === "pending"
    ? "priority DESC, runAt"
    : q.status === "running"
    ? "started DESC"
    : "COALESCE(finished, updated) DESC";
  const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM _jobs ${where}`).get(...params)!.n);
  const items = (db.prepare(`SELECT * FROM _jobs ${where} ORDER BY ${order} LIMIT ? OFFSET ?`)
    .all(...params, perPage, (page - 1) * perPage)).map(toRow);
  return { page, perPage, totalItems: total, totalPages: Math.ceil(total / perPage), items };
}

/** The newest jobs of a schedule, for the crons page and the home. */
export function scheduleJobs(db: DatabaseSync, schedule: string, limit: number): JobRow[] {
  return (db.prepare(`SELECT * FROM _jobs WHERE schedule = ? ORDER BY created DESC LIMIT ?`)
    .all(schedule, limit)).map(toRow);
}

/** A schedule's day: runs finished since `since` and how many of them failed. */
export function scheduleDay(db: DatabaseSync, schedule: string, since: number) {
  const r = db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(status = 'failed'), 0) AS f FROM _jobs
     WHERE schedule = ? AND created >= ? AND status IN ('done', 'failed')`,
  ).get(schedule, since) as { n: number; f: number };
  return { runs: Number(r.n), failed: Number(r.f) };
}

/**
 * With keepDone the good runs of a schedule are dropped, so its newest row may be an old failure it already recovered
 * from. lastGood holds the newest dropped one: later than every finished row, the last run went well. Returns that
 * time, or null when the rows speak for themselves.
 */
export function goodSlot(db: DatabaseSync, schedule: string): number | null {
  const r = prepared(
    db,
    `SELECT lastGood AS at FROM _queue_schedules s WHERE id = ?
       AND lastGood > COALESCE((SELECT MAX(finished) FROM _jobs
         WHERE schedule = s.id AND status IN ('done', 'failed')), 0)`,
  ).get(schedule) as { at: number } | undefined;
  return r ? Number(r.at) : null;
}

/** The numbers of /api/queue/health, per queue. */
export function queueStats(db: DatabaseSync, now: number) {
  // Live jobs from their own indexes, finished ones only of the last hour (`+queue` keeps the planner on the finish
  // time): the rest of the table is never read, however long the retention is.
  const stats = db.prepare(
    `SELECT pending, due, scheduled, running, oldestPendingMs, expiredLeases, done5m, failed5m, done1h, failed1h FROM
     (SELECT COUNT(*) AS pending, COUNT(*) FILTER (WHERE runAt <= :now) AS due,
        COUNT(*) FILTER (WHERE runAt > :now) AS scheduled,
        :now - MIN(runAt) FILTER (WHERE runAt <= :now) AS oldestPendingMs
      FROM _jobs WHERE queue = :queue AND status = 'pending'),
     (SELECT COUNT(*) AS running, COUNT(*) FILTER (WHERE leaseUntil < :now) AS expiredLeases
      FROM _jobs WHERE queue = :queue AND status = 'running'),
     (SELECT COUNT(*) FILTER (WHERE status = 'done' AND finished >= :now - 300000) AS done5m,
        COUNT(*) FILTER (WHERE status = 'failed' AND finished >= :now - 300000) AS failed5m,
        COUNT(*) FILTER (WHERE status = 'done') AS done1h, COUNT(*) FILTER (WHERE status = 'failed') AS failed1h
      FROM _jobs WHERE +queue = :queue AND status IN ('done', 'failed') AND finished >= :now - 3600000)`,
  );
  return Object.fromEntries(
    ["normal", "heavy"].map((queue) => [queue, { ...stats.get({ now, queue }) } as Record<string, number | null>]),
  );
}

/** Jobs per status, optionally of one queue / name / schedule: the Queue page's tab counts. */
export function statusCounts(db: DatabaseSync, q: ListQuery = {}): Record<string, number> {
  const { where, params } = filtered(q);
  const rows = db.prepare(`SELECT status, COUNT(*) AS n FROM _jobs ${where} GROUP BY status`).all(...params);
  const out: Record<string, number> = { pending: 0, running: 0, done: 0, failed: 0, canceled: 0 };
  for (const r of rows) out[String(r.status)] = Number(r.n);
  return out;
}

/** Due pending names per queue, for "no consumer" in the health. */
export function pendingNames(db: DatabaseSync): { queue: QueueName; name: string; n: number }[] {
  return db.prepare(`SELECT queue, name, COUNT(*) AS n FROM _jobs WHERE status = 'pending' GROUP BY queue, name`)
    .all().map((r) => ({ ...r }) as { queue: QueueName; name: string; n: number });
}

export interface Retention {
  /** Done jobs of the consumer; default 7 days. */
  doneDays: number;
  /** Failed and canceled; default 30 days. */
  failedDays: number;
  /** Also keep only the newest of the done jobs, dropped as each one ends; unset, only the days count. */
  keepDone?: number;
}

export const DEFAULT_RETENTION: Retention = { doneDays: 7, failedDays: 30 };

/**
 * Retention (§3): done system jobs (`__*`) after 24 h, done ones after doneDays, failed/canceled after failedDays.
 */
export function cleanupJobs(db: DatabaseSync, r: Retention, now: number): number {
  const rules: [string, number][] = [
    ["status = 'done' AND name LIKE '\\_\\_%' ESCAPE '\\'", 1],
    ["status = 'done'", r.doneDays],
    ["status IN ('failed', 'canceled')", r.failedDays],
  ];
  let n = 0;
  for (const [cond, days] of rules) {
    n += Number(db.prepare(`DELETE FROM _jobs WHERE ${cond} AND finished < ?`).run(now - days * 86_400_000).changes);
  }
  return n;
}

/**
 * The restore's sweep (§8), on the restored file before it is swapped in: nothing that was pending or running when the
 * zip was taken runs again (the backup itself, old sends).
 */
export function sweepRestored(db: DatabaseSync, now: number): void {
  try {
    db.prepare(
      `UPDATE _jobs SET status = 'canceled', errorCode = 'restored', error = 'Swept by a backup restore.',
         finished = ?, updated = ?, leaseId = NULL WHERE status IN ('pending', 'running')`,
    ).run(now, now);
  } catch (e) {
    // A zip from before the queue has no _jobs: nothing to sweep.
    if (!/no such table/i.test((e as Error).message)) throw e;
  }
}

/**
 * Holds a dedupe key with a row nobody claims (no node has a handler for `name`): work that runs outside the queue
 * (the restore, on the serve) excludes the jobs under the same key through the same unique index, on every path that
 * enqueues them (POST, runNow, the scheduler). Null when the key is taken. The lease lapses on its own if the holder
 * dies: the claim's sweep ends it as lease_expired.
 */
export function holdKey(
  db: DatabaseSync,
  key: string,
  name: string,
  node: string,
  ttlMs: number,
  now: number,
  payload: unknown = null,
) {
  return insertRow(db, {
    id: newId(),
    queue: "heavy",
    name,
    payload: JSON.stringify(payload),
    status: "running",
    runAt: now,
    attempts: 1,
    maxAttempts: 1,
    backoffMs: 0,
    timeoutMs: ttlMs,
    leaseMs: ttlMs,
    leaseId: crypto.randomUUID(),
    leaseUntil: now + ttlMs,
    node,
    dedupe: key,
    started: now,
    created: now,
    updated: now,
  });
}

/** Ends a held key: done, or failed with the error. */
export function releaseKey(db: DatabaseSync, id: string, error: string | null, now: number): void {
  db.prepare(
    `UPDATE _jobs SET status = ?, error = ?, errorCode = ?, finished = ?, updated = ?, leaseId = NULL
     WHERE id = ? AND status = 'running'`,
  ).run(error ? "failed" : "done", error ?? "", error ? "handler" : "", now, now, id);
}

/**
 * Gives a job back as if it never started: its executor did not come up (a broken setup in a deploy). No try is spent
 * and no quarantine; it waits `delayMs` (the launch backoff) before it can be claimed again (R2).
 */
export function release(db: DatabaseSync, o: Owner, reason: string, out: Outcome, now: number, delayMs: number) {
  const row = db.prepare(`SELECT cancel FROM _jobs WHERE id = ? AND leaseId = ?`).get(o.id, o.leaseId) as
    | { cancel: number }
    | undefined;
  if (row?.cancel) return nack(db, o, "Canceled.", "canceled_running", out, now);
  const set = "status = 'pending', attempts = attempts - 1, runAt = ?, error = ?, leaseId = NULL";
  return endTry(db, o, out, now, { ok: false, error: reason, code: "crashed" }, set, now + delayMs, reason);
}

/** Claims one given pending job (a bare app's run of its own job), under a fresh lease token. */
export function claimById(db: DatabaseSync, id: string, node: string, now: number): JobRow | null {
  return rowOf(
    db.prepare(
      `UPDATE _jobs SET status = 'running', leaseId = ?, node = ?, attempts = attempts + 1, leaseUntil = ? + leaseMs,
       started = ?, updated = ?, cancel = 0 WHERE id = ? AND status = 'pending' RETURNING *`,
    ).get(crypto.randomUUID(), node, now, now, now, id),
  );
}
