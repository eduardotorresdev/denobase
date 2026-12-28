import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { holdsTransaction, prepared } from "../core/db.ts";
import { badRequest } from "../core/errors.ts";
import { quoteIdent } from "../schema/mod.ts";
import { dbPath } from "../workers/mod.ts";
import { spawnThread, type Thread } from "./thread.ts";

/**
 * SQLite runs on the thread that serves requests: while a statement reads a big table, nobody else is answered. Such
 * reads go to one thread with a read-only connection of its own. In WAL it sees every commit made before the statement
 * starts, so a read still sees the writes before it; a read inside a transaction never goes there.
 */

type Row = Record<string, unknown>;

export interface ReadRequest {
  path: string;
  sql: string;
  params: SQLInputValue[];
}
export type ReadResponse = { started: true } | { rows: Row[] } | { error: string };

export interface ReaderOptions {
  /** A full scan of a table with more rows than this is heavy. Default 50 000. */
  heavyRows?: number;
  /** A statement running longer than this fails with a 400, PocketBase's query timeout. Default 30 s. */
  timeoutMs?: number;
  /** Reads waiting for the thread; one more runs on the caller's connection, as without a reader. Default 32. */
  maxQueue?: number;
  /** The thread stops after this long without a read. Default 60 s. */
  idleMs?: number;
}

/** The thread gave no answer (it failed, was stopped, or lacks a function of the app): the caller reads by itself. */
class Unanswered extends Error {}

interface Job extends ReadRequest, PromiseWithResolvers<Row[]> {}

interface Plan {
  /** Tables read from end to end. */
  scans: string[];
  /** Sorts or groups before the first row comes out, so a LIMIT stops nothing. */
  sorts: boolean;
  at: number;
}

const BOOT_MS = 10_000;
/** A plan is weighed again after this: indexes and statistics change. */
const PLAN_MS = 60_000;
const PLANS_PER_DB = 1_000;

const readers = new WeakMap<DatabaseSync, Reader>();

export class Reader {
  readonly heavyRows: number;
  readonly timeoutMs: number;
  readonly maxQueue: number;
  readonly idleMs: number;
  readonly #dbs = new Map<DatabaseSync, { path: string; plans: Map<string, Plan> }>();
  readonly #queue: Job[] = [];
  #thread?: Thread;
  /** Whether the thread holds the process open; ref() and unref() count, so they are only called in pairs. */
  #held = false;
  #busy?: Job;
  /** The running job's limit, or the idle thread's. */
  #timer?: ReturnType<typeof setTimeout>;
  #paused = false;
  /** Reads the thread answered; for tests and stats. */
  answered = 0;

  constructor(o: ReaderOptions = {}) {
    this.heavyRows = o.heavyRows ?? 50_000;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.maxQueue = o.maxQueue ?? 32;
    this.idleMs = o.idleMs ?? 60_000;
  }

  /** Serves db's heavy reads. Nothing for a db in memory, or outside WAL (a reader there blocks the writers). */
  attach(db: DatabaseSync): void {
    const path = dbPath(db);
    if (!path || db.prepare("PRAGMA journal_mode").get()?.journal_mode !== "wal") return;
    this.#dbs.set(db, { path, plans: new Map() });
    readers.set(db, this);
  }

  /** The rows of a heavy read, or undefined when the caller should run it on its own connection. */
  read(db: DatabaseSync, sql: string, params: SQLInputValue[], stopsAt?: number): Promise<Row[]> | undefined {
    const own = this.#dbs.get(db);
    // db.isTransaction too: a BEGIN by hand leaves no frame to tell whose it is.
    if (!own || this.#paused || db.isTransaction || holdsTransaction(db)) return undefined;
    if (this.#queue.length >= this.maxQueue || !this.#heavy(db, own.plans, sql, stopsAt)) return undefined;
    const job: Job = { path: own.path, sql, params, ...Promise.withResolvers<Row[]>() };
    this.#queue.push(job);
    this.#pump();
    return job.promise.catch((e) => {
      if (e instanceof Unanswered) return prepared(db, sql).all(...params) as Row[];
      throw e;
    });
  }

  /** Stops the thread and sends every read back to its caller's connection, until resume(). */
  async pause(): Promise<void> {
    this.#paused = true;
    const waiting = this.#queue.splice(0);
    const stopped = this.#stop(new Unanswered("the reader stopped"));
    for (const job of waiting) job.reject(new Unanswered("the reader stopped"));
    await stopped;
  }

  resume(): void {
    this.#paused = false;
  }

  /** For good: the app is closing. */
  async close(): Promise<void> {
    for (const db of this.#dbs.keys()) if (readers.get(db) === this) readers.delete(db);
    this.#dbs.clear();
    await this.pause();
  }

  #heavy(db: DatabaseSync, plans: Map<string, Plan>, sql: string, stopsAt?: number): boolean {
    let plan = plans.get(sql);
    if (!plan || Date.now() - plan.at > PLAN_MS) {
      if (plans.size >= PLANS_PER_DB) plans.clear();
      plans.set(sql, plan = planOf(db, sql));
    }
    if (stopsAt !== undefined && stopsAt <= this.heavyRows && !plan.sorts) return false;
    return plan.scans.some((t) => rowsOf(db, t) > this.heavyRows);
  }

  #pump(): void {
    if (this.#busy) return;
    clearTimeout(this.#timer);
    const job = this.#queue.shift();
    if (!job) {
      if (!this.#thread) return;
      // Idle: it neither keeps the process alive nor stays for long.
      if (this.#held) this.#thread.unref();
      this.#held = false;
      this.#timer = setTimeout(() => void this.#stop(), this.idleMs);
      Deno.unrefTimer(this.#timer as unknown as number);
      return;
    }
    this.#busy = job;
    if (!this.#thread) this.#thread = this.#spawn();
    else if (!this.#held) this.#thread.ref();
    this.#held = true;
    this.#limit(BOOT_MS, () => new Unanswered("the reader did not start"));
    try {
      this.#thread.postMessage({ path: job.path, sql: job.sql, params: job.params } satisfies ReadRequest);
    } catch {
      this.#settle((j) => j.reject(new Unanswered("the params cannot be sent")));
    }
  }

  #limit(ms: number, error: () => Error): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.#stop(error());
      this.#pump();
    }, ms);
  }

  #spawn(): Thread {
    const t = spawnThread(new URL("./reader_worker.ts", import.meta.url));
    t.on("message", (m: ReadResponse) => {
      if (t !== this.#thread) return;
      if ("started" in m) {
        this.#limit(
          this.timeoutMs,
          () => Object.assign(badRequest(), { cause: `the query passed ${this.timeoutMs} ms` }),
        );
        return;
      }
      if ("rows" in m) this.answered++;
      this.#settle((job) => "rows" in m ? job.resolve(m.rows) : job.reject(new Unanswered(m.error)));
    });
    t.on("error", (e: Error) => {
      if (t !== this.#thread) return;
      void this.#stop(new Unanswered(e.message));
      this.#pump();
    });
    return t;
  }

  /** Ends the running job and starts the next. */
  #settle(end: (job: Job) => void): void {
    const job = this.#busy;
    this.#busy = undefined;
    if (job) end(job);
    this.#pump();
  }

  /** Drops the thread; the job it was running, if any, fails with why. */
  async #stop(why?: Error): Promise<void> {
    clearTimeout(this.#timer);
    const thread = this.#thread, job = this.#busy;
    this.#thread = this.#busy = undefined;
    if (why) job?.reject(why);
    await thread?.terminate();
  }
}

/**
 * The rows of sql through db's reader, or undefined when the caller should run it itself, at once: no reader, inside a
 * transaction, or a statement that reads little. stopsAt: the rows it reads at most if its plan sorts nothing (a page
 * with no condition).
 */
export function readAway(
  db: DatabaseSync,
  sql: string,
  params: SQLInputValue[],
  stopsAt?: number,
): Promise<Row[]> | undefined {
  return readers.get(db)?.read(db, sql, params, stopsAt);
}

/** One read (SELECT) on db, away from the serving thread when it is heavy: for logs, traces and queue statistics. */
export async function readRows<T = Row>(db: DatabaseSync, sql: string, params: SQLInputValue[] = []): Promise<T[]> {
  return await (readAway(db, sql, params) ?? prepared(db, sql).all(...params)) as T[];
}

/** Before db's file is replaced (a restore): the thread lets go of it, and nothing opens it again until resumed. */
export async function pauseReader(db: DatabaseSync): Promise<void> {
  await readers.get(db)?.pause();
}

export function resumeReader(db: DatabaseSync): void {
  readers.get(db)?.resume();
}

/** The highest rowid: at least the row count, and one seek whatever the size. */
const rowsOf = (db: DatabaseSync, table: string): number =>
  Number(prepared(db, `SELECT max(_rowid_) AS n FROM ${quoteIdent(table)}`).get()!.n ?? 0);

const ALIASED =
  /\b(?:FROM|JOIN)\s+"?(\w+)"?\s+(?:AS\s+)?(?!(?:AS|ON|LEFT|INNER|CROSS|JOIN|WHERE|GROUP|ORDER|LIMIT|UNION)\b)"?(\w+)/gi;

function planOf(db: DatabaseSync, sql: string): Plan {
  let steps: string[];
  try {
    steps = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String(r.detail));
  } catch {
    steps = []; // the caller's own run tells what is wrong with it
  }
  // An automatic index is built for the statement, by reading the whole table.
  const whole = (s: string) =>
    (s.startsWith("SCAN ") && !s.includes(" VIRTUAL TABLE ")) || /^SEARCH .* USING AUTOMATIC /.test(s);
  const names = steps.filter(whole).map((s) => s.split(" ")[1]);
  const plan: Plan = { scans: [], sorts: steps.some((s) => s.startsWith("USE TEMP B-TREE")), at: Date.now() };
  if (!names.length) return plan;
  // The plan names a table by its alias, which for a view's sources is in the view's own SQL.
  const views = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'view'").all().map((r) => String(r.sql));
  const aliases = new Map([...views, sql].flatMap((s) => [...s.matchAll(ALIASED)].map((m) => [m[2], m[1]] as const)));
  for (const name of new Set(names)) {
    const table = [name, aliases.get(name)].find((t) => {
      try {
        return t !== undefined && rowsOf(db, t) >= 0;
      } catch {
        return false; // an alias, a view, a subquery
      }
    });
    if (table) plan.scans.push(table);
  }
  return plan;
}
