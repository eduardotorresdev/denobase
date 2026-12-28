import type { DatabaseSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { txSync } from "../core/db.ts";
import { notFound } from "../core/errors.ts";
import { stamp } from "../core/time.ts";
import { deleteInBatches, deleteOldestInBatches } from "../cron/tasks/batched_delete.ts";
import { sha256Hex } from "../files/s3/sigv4.ts";
import type { Page } from "../logs/mod.ts";
import { Notifications } from "../notifications/registry.ts";
import { paging } from "../telemetry/aux_db.ts";
import { currentTrace } from "../telemetry/context.ts";
import { shapeOf } from "./fingerprint.ts";

/**
 * Unexpected errors (an HTTP 500, a failed job run) grouped into issues: `_issues` in the auxiliary db holds one row
 * per fingerprint with its count, first, last and state, `_issue_hours` its count per hour. Errors add up in memory
 * and are written together, so a flood of the same one costs a map update each. Every process (serve, executors)
 * writes the same tables; the write lock decides which of them saw an issue first, so an alert goes out once.
 */

/** What an alert may be about: never seen before, back after it was resolved, far above its own usual rate. */
export type IssueEvent = "new" | "regressed" | "spike";
export type IssueState = "open" | "resolved";

/** Who hears about issues, through the app's notifications: a provider (`whatsapp-web`, `email`) or a named route. */
export interface IssueAlert {
  provider?: string;
  /** A purpose of `notifications.route`, in the place of `provider`. */
  route?: string;
  to: string | string[];
  /** Default: all of them. */
  on?: IssueEvent[];
}

export interface Issue {
  id: string;
  type: string;
  message: string;
  /** `file:line` of the app's code that threw, the last time. */
  place: string;
  /** What was running, the last time: `GET /api/x/:id`, `job name`, `cron id`. */
  where: string;
  count: number;
  first: string;
  last: string;
  lastTrace: string;
  state: IssueState;
  /** Counts of the last 24 hours, oldest first; the last one is the hour in progress. */
  hours: number[];
}

/** An issue an alert is due for, as the digest job reads it. */
export interface DueIssue extends Omit<Issue, "hours"> {
  events: IssueEvent[];
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** How long a serve gathers errors before it writes them together. */
export const ISSUES_EVERY_MS = 2_000;
const RETRY_MS = 1_000;
/** Issues waiting for a write; more are dropped and counted. */
const MAX_PENDING = 1_000;
/** Different messages one place may make before the rest count as one issue: what normalizing did not catch. */
export const MAX_VARIANTS = 20;
const MAX_PLACES = 1_000;
/** An issue alerts at most once in this long (not when it comes back after being resolved). */
export const COOLDOWN_MS: number = HOUR;
/** A spike: this many in the hour, and this many times the hourly mean of the day before. */
export const SPIKE_MIN = 100;
export const SPIKE_FACTOR = 10;
/** An alert not sent in this long is dropped: old news. */
const MARK_MS = 6 * HOUR;
export const MAX_ISSUES = 2_000;
const KEEP_HOURS_MS = 7 * DAY;
const KEEP_RESOLVED_MS = 30 * DAY;
const KEEP_OPEN_MS = 90 * DAY;

/** The jobs that send alerts: their own failures are never issues, or a dead provider would feed itself. */
export const DIGEST_JOB = "__denobaseIssueDigest__";
export const ALERT_JOB = "__denobaseIssueAlert__";
const OWN_JOBS = new Set([`job ${DIGEST_JOB}`, `job ${ALERT_JOB}`]);

const EVENTS: IssueEvent[] = ["new", "regressed", "spike"];
const hourOf = (ms: number) => Math.floor(ms / HOUR);

interface Pending {
  type: string;
  message: string;
  place: string;
  where: string;
  count: number;
  first: number;
  last: number;
  trace: string;
}

export class Issues {
  /** Errors not counted because too many different ones were waiting. */
  dropped = 0;
  #pending = new Map<string, Pending>();
  readonly #variants = new Map<string, Set<string>>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  readonly #rules: IssueAlert[] = [];
  #asking: Promise<unknown> = Promise.resolve();
  #closed = false;
  /** Runs fn outside the context of whoever recorded the error: its transaction may roll back. */
  readonly #outside = AsyncLocalStorage.snapshot();

  /**
   * everyMs: how long an error may wait for the batch it is written in (a serve); 0 writes each one at once.
   * askDigest enqueues the job that sends the alerts due.
   */
  constructor(
    readonly db: DatabaseSync,
    readonly everyMs: number = 0,
    readonly askDigest: (now: number, lastAlert: number) => Promise<unknown> = () => Promise.resolve(),
  ) {
    db.exec(`CREATE TABLE IF NOT EXISTS _issues (
      fingerprint TEXT PRIMARY KEY NOT NULL, type TEXT DEFAULT '' NOT NULL, message TEXT DEFAULT '' NOT NULL,
      place TEXT DEFAULT '' NOT NULL, source TEXT DEFAULT '' NOT NULL, count INTEGER DEFAULT 0 NOT NULL,
      first INTEGER DEFAULT 0 NOT NULL, last INTEGER DEFAULT 0 NOT NULL, "lastTrace" TEXT DEFAULT '' NOT NULL,
      state TEXT DEFAULT 'open' NOT NULL, "resolvedAt" INTEGER DEFAULT 0 NOT NULL,
      due TEXT DEFAULT '' NOT NULL, "dueAt" INTEGER DEFAULT 0 NOT NULL, "alertedAt" INTEGER DEFAULT 0 NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_issues_state_last ON _issues (state, last);
      CREATE INDEX IF NOT EXISTS idx_issues_last ON _issues (last);
      CREATE TABLE IF NOT EXISTS _issue_hours (fingerprint TEXT NOT NULL, hour INTEGER NOT NULL,
      count INTEGER NOT NULL, PRIMARY KEY (fingerprint, hour));
      CREATE INDEX IF NOT EXISTS idx_issue_hours_hour ON _issue_hours (hour);`);
  }

  /**
   * Who to tell. Call it in the setup module: errors are found, and alerts sent, in every process. The provider is one
   * of the app's notifications (`notifications.register`); without them the alert job fails, and nothing else does.
   */
  alert(rule: IssueAlert): () => void {
    const to = [rule.to].flat().filter(Boolean);
    if (!to.length) throw new Error("issues.alert: no one in `to`");
    if (!rule.provider === !rule.route) throw new Error("issues.alert: give a provider or a route");
    if (rule.route && !("route" in Notifications.prototype)) {
      throw new Error("issues.alert: these notifications have no routes; give a provider");
    }
    const unknown = rule.on?.find((e) => !EVENTS.includes(e));
    if (unknown) throw new Error(`issues.alert: unknown event "${unknown}"`);
    const own = { ...rule, to };
    this.#rules.push(own);
    return () => void this.#rules.splice(this.#rules.indexOf(own) >>> 0, 1);
  }

  get rules(): readonly IssueAlert[] {
    return this.#rules;
  }

  /**
   * Counts one unexpected error; where says what was running (`GET /api/x/:id`, `job name`). It never throws: it runs
   * where something already failed.
   */
  record(
    error: unknown,
    where: string = "",
    traceId: string = currentTrace()?.traceId ?? "",
    now: number = Date.now(),
  ): void {
    if (this.#closed || OWN_JOBS.has(where)) return;
    try {
      const s = shapeOf(error);
      const origin = `${s.type}\u0000${s.frame}`;
      const key = `${origin}\u0000${this.#variant(origin, s.pattern)}`;
      const p = this.#pending.get(key);
      if (p) {
        p.count++;
        Object.assign(p, { place: s.place, where, last: now, trace: traceId || p.trace });
      } else if (this.#pending.size >= MAX_PENDING) {
        this.dropped++;
      } else {
        const { type, message, place } = s;
        this.#pending.set(key, { type, message, place, where, count: 1, first: now, last: now, trace: traceId });
      }
      if (this.everyMs) this.#schedule(this.everyMs);
      else this.flush(now);
    } catch (e) {
      console.error("issues: could not record an error", e);
    }
  }

  /** The message to compare; past MAX_VARIANTS different ones from one place, the same for all the others. */
  #variant(origin: string, pattern: string): string {
    let seen = this.#variants.get(origin);
    if (!seen) {
      if (this.#variants.size >= MAX_PLACES) this.#variants.clear();
      this.#variants.set(origin, seen = new Set());
    }
    if (seen.has(pattern)) return pattern;
    if (seen.size >= MAX_VARIANTS) return "*";
    seen.add(pattern);
    return pattern;
  }

  #schedule(ms: number): void {
    if (this.#timer !== undefined || this.#closed) return;
    this.#timer = setTimeout(() => this.flush(), ms);
  }

  /** Writes what waits; every read goes through it. */
  flush(now: number = Date.now()): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (!this.#pending.size) return;
    // Someone's transaction is open on this connection: written inside it, the counts would go with its rollback.
    if (this.db.isTransaction) return this.#schedule(RETRY_MS);
    const batch = this.#pending;
    this.#pending = new Map();
    let due = false;
    try {
      due = txSync(this.db, () => this.#write(batch, now));
    } catch (e) {
      if (!this.#closed && /locked|busy/i.test(String((e as Error)?.message))) {
        // Nothing new was added meanwhile: this all ran in one turn.
        this.#pending = batch;
        return this.#schedule(RETRY_MS);
      }
      console.error("issues flush failed", e);
    }
    if (due) this.#ask(now);
  }

  /** Adds the batch to the tables; whether an alert became due. */
  #write(batch: Map<string, Pending>, now: number): boolean {
    const get = this.db.prepare(
      `SELECT state, "resolvedAt", due, "alertedAt" FROM _issues WHERE fingerprint = ?`,
    );
    const put = this.db.prepare(
      `INSERT INTO _issues (fingerprint, type, message, place, source, count, first, last, "lastTrace")
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (fingerprint) DO UPDATE SET count = count + excluded.count, last = MAX(last, excluded.last),
         message = excluded.message, place = excluded.place, source = excluded.source,
         "lastTrace" = CASE WHEN excluded."lastTrace" = '' THEN "lastTrace" ELSE excluded."lastTrace" END`,
    );
    const addHour = this.db.prepare(
      `INSERT INTO _issue_hours (fingerprint, hour, count) VALUES (?, ?, ?)
       ON CONFLICT (fingerprint, hour) DO UPDATE SET count = count + excluded.count RETURNING count`,
    );
    const reopen = this.db.prepare(`UPDATE _issues SET state = 'open', "resolvedAt" = 0 WHERE fingerprint = ?`);
    const mark = this.db.prepare(`UPDATE _issues SET due = ?, "dueAt" = ? WHERE fingerprint = ?`);
    let due = false;
    for (const [key, p] of batch) {
      const id = sha256Hex(key).slice(0, 16);
      const before = get.get(id) as
        | { state: IssueState; resolvedAt: number; due: string; alertedAt: number }
        | undefined;
      put.run(id, p.type, p.message, p.place, p.where, p.count, p.first, p.last, p.trace);
      const hour = Number((addHour.get(id, hourOf(p.last), p.count) as { count: number }).count);
      let event: IssueEvent | undefined;
      if (!before) event = "new";
      else if (before.state === "resolved") {
        // One counted before the resolve and written after it did not come back.
        if (p.last > before.resolvedAt) {
          reopen.run(id);
          event = "regressed";
        }
      } else if (this.#wants("spike") && this.#spikes(id, hourOf(p.last), hour)) event = "spike";
      if (!event || !this.#wants(event)) continue;
      if (event === "spike" && now - before!.alertedAt < COOLDOWN_MS) continue;
      const events = (before?.due ?? "").split(",").filter(Boolean);
      if (events.includes(event)) continue;
      mark.run([...events, event].join(","), now, id);
      due = true;
    }
    return due;
  }

  #wants(event: IssueEvent): boolean {
    return this.#rules.some((r) => !r.on || r.on.includes(event));
  }

  #spikes(id: string, hour: number, count: number): boolean {
    if (count < SPIKE_MIN) return false;
    const day = this.db.prepare(
      `SELECT IFNULL(SUM(count), 0) AS n FROM _issue_hours WHERE fingerprint = ? AND hour >= ? AND hour < ?`,
    ).get(id, hour - 24, hour) as { n: number };
    return count >= SPIKE_FACTOR * Number(day.n) / 24;
  }

  #ask(now: number): void {
    const { at } = this.db.prepare(`SELECT IFNULL(MAX("alertedAt"), 0) AS at FROM _issues`).get() as { at: number };
    // What is due stays due in the table: a job that could not be enqueued is asked for again by cleanup().
    this.#asking = this.#outside(async () => {
      try {
        await this.askDigest(now, Number(at));
      } catch (e) {
        console.error("issues: could not enqueue the alert", e);
      }
    });
  }

  /** Resolves once the alert job asked for so far is in the queue (an executor about to exit waits for it). */
  async settled(): Promise<void> {
    await this.#asking;
  }

  /** The issues an alert is due for, the most frequent first. */
  due(): DueIssue[] {
    return (this.db.prepare(`SELECT * FROM _issues WHERE due <> '' ORDER BY count DESC, fingerprint`).all() as Row[])
      .map((r) => ({ ...toIssue(r), events: String(r.due).split(",") as IssueEvent[] }));
  }

  /** The alerts of these issues are in the queue. One that became due for more meanwhile stays due. */
  alerted(issues: DueIssue[], now: number = Date.now()): void {
    const done = this.db.prepare(`UPDATE _issues SET due = '', "alertedAt" = ? WHERE fingerprint = ? AND due = ?`);
    txSync(this.db, () => {
      for (const i of issues) done.run(now, i.id, i.events.join(","));
    });
  }

  /** Newest first, in PB's page shape. */
  list(q: { state?: IssueState; page?: number; perPage?: number } = {}, now: number = Date.now()): Page<Issue> {
    this.flush();
    const { page, perPage } = paging(q, 200);
    const where = q.state ? "WHERE state = ?" : "", params = q.state ? [q.state] : [];
    const totalItems = Number(
      (this.db.prepare(`SELECT COUNT(*) AS n FROM _issues ${where}`).get(...params) as { n: number }).n,
    );
    const rows = this.db.prepare(`SELECT * FROM _issues ${where} ORDER BY last DESC, fingerprint LIMIT ? OFFSET ?`)
      .all(...params, perPage, (page - 1) * perPage) as Row[];
    const items = rows.map((r) => this.#withHours(r, now));
    return { page, perPage, totalItems, totalPages: Math.ceil(totalItems / perPage), items };
  }

  get(id: string, now: number = Date.now()): Issue {
    this.flush();
    const row = this.db.prepare(`SELECT * FROM _issues WHERE fingerprint = ?`).get(id) as Row | undefined;
    if (!row) throw notFound();
    return this.#withHours(row, now);
  }

  #withHours(row: Row, now: number): Issue {
    const from = hourOf(now) - 23;
    const hours: number[] = Array(24).fill(0);
    const counted = this.db.prepare(`SELECT hour, count FROM _issue_hours WHERE fingerprint = ? AND hour >= ?`)
      .all(String(row.fingerprint), from) as { hour: number; count: number }[];
    for (const h of counted) if (h.hour - from < 24) hours[h.hour - from] = Number(h.count);
    return { ...toIssue(row), hours };
  }

  /** Resolved, an issue that happens again is reopened and counts as `regressed`. */
  setState(id: string, state: IssueState, now: number = Date.now()): Issue {
    this.flush();
    this.db.prepare(
      state === "resolved"
        ? `UPDATE _issues SET state = 'resolved', "resolvedAt" = ?, due = '' WHERE fingerprint = ? AND state = 'open'`
        : `UPDATE _issues SET state = 'open', "resolvedAt" = 0 WHERE ? > 0 AND fingerprint = ?`,
    ).run(now, id);
    return this.get(id, now);
  }

  /** Run by the grouped cleanup job: old hours and issues, the row cap, and alerts nobody could send. */
  async cleanup(now: number = Date.now()): Promise<void> {
    await deleteInBatches(this.db, "_issue_hours", "hour < ?", [hourOf(now - KEEP_HOURS_MS)]);
    await deleteInBatches(this.db, "_issues", "state = 'resolved' AND last < ?", [now - KEEP_RESOLVED_MS]);
    await deleteInBatches(this.db, "_issues", "last < ?", [now - KEEP_OPEN_MS]);
    const { n } = this.db.prepare(`SELECT COUNT(*) AS n FROM _issues`).get() as { n: number };
    if (n > MAX_ISSUES) await deleteOldestInBatches(this.db, "_issues", "last", n - MAX_ISSUES);
    await deleteInBatches(this.db, "_issue_hours", "fingerprint NOT IN (SELECT fingerprint FROM _issues)", []);
    this.db.prepare(`UPDATE _issues SET due = '' WHERE due <> '' AND "dueAt" < ?`).run(now - MARK_MS);
    if (this.#rules.length && this.db.prepare(`SELECT 1 FROM _issues WHERE due <> '' LIMIT 1`).get()) {
      this.#ask(now);
      await this.settled();
    }
  }

  /** Shutdown: writes what waits and records nothing more. */
  async close(): Promise<void> {
    this.#closed = true;
    this.flush();
    await this.settled();
  }
}

type Row = Record<string, unknown>;

function toIssue(r: Row): Omit<Issue, "hours"> {
  return {
    id: String(r.fingerprint),
    type: String(r.type),
    message: String(r.message),
    place: String(r.place),
    where: String(r.source),
    count: Number(r.count),
    first: stamp(new Date(Number(r.first))),
    last: stamp(new Date(Number(r.last))),
    lastTrace: String(r.lastTrace),
    state: r.state as IssueState,
  };
}
