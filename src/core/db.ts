import { DatabaseSync, type StatementSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import { traceTx } from "../telemetry/instrument/tx.ts";
import { traced } from "../telemetry/instrument/child.ts";
import { SpanKind } from "../telemetry/span.ts";
import { currentSpan } from "../telemetry/context.ts";
import { syncExternalCommits } from "./coherence.ts";

/** How long a write waits for another connection's lock before "database is locked". */
export const BUSY_TIMEOUT_MS = 5000;

/** A write transaction holding the lock longer than this is logged with its request or job: it makes others wait. */
export const LONG_HOLD_MS = 1000;

const ms = (t: number) => Math.round(t * 1000) / 1000;

/**
 * How much of a db file a connection reads through the system's own page cache, shared by every connection and
 * process, instead of copying it into a cache of its own. What is past it goes through cache_size.
 *
 * A file cut short under a mapping kills the process (SIGBUS), so nothing here may truncate or overwrite an open db:
 * a restore extracts to new files and renames (swapDataDir), which leaves a mapped inode as it was, and SQLite itself
 * (VACUUM, checkpoints) only shortens a file once no reader needs the pages it drops. Off on Windows, where a mapped
 * file cannot be renamed or shortened at all.
 */
export const MMAP_BYTES = Deno.build.os === "windows" ? 0 : 256 * 1024 * 1024;

/**
 * The pragmas every connection the app opens gets, so the HTTP thread, the job worker, the backup copy and the
 * maintenance connections behave alike. A file is read through a mapping (MMAP_BYTES), so its connections keep only a
 * small page cache (SQLite's own default) for what they write and what is still in the WAL; without the mapping it is
 * PB's 32 MB. Temp tables stay in memory. A writable file connection also gets WAL and synchronous=NORMAL, which drops
 * the fsync per commit: a power loss may undo the last commits but never corrupts the file. A read-only one only gets
 * the cache, mapping and temp settings.
 */
export function tuneConnection(db: DatabaseSync, opts: { file: boolean; readOnly?: boolean }): void {
  const mapped = opts.file && MMAP_BYTES > 0;
  db.exec(
    `PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}; PRAGMA cache_size = ${mapped ? -2000 : -32000}; ` +
      `PRAGMA temp_store = MEMORY;${mapped ? ` PRAGMA mmap_size = ${MMAP_BYTES};` : ""}`,
  );
  if (opts.readOnly) return;
  db.exec("PRAGMA foreign_keys = ON;");
  if (opts.file) db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
}

/**
 * The serving thread's connections never checkpoint the WAL: the auto-checkpoint lands (~50 ms) inside whichever
 * request commit crosses the threshold. The job worker checkpoints instead (system jobs `__denobaseWalCheckpoint__`
 * and `__denobaseWalTruncate__`); a checkpoint covers the whole file, whichever connection runs it.
 */
export function offRequestCheckpoints(db: DatabaseSync): DatabaseSync {
  db.exec("PRAGMA wal_autocheckpoint = 0;");
  return db;
}

/** Opens SQLite with the pragmas the API relies on (FKs, WAL for file DBs, PB's tuning). */
export function openDb(path = ":memory:"): DatabaseSync {
  const db = new DatabaseSync(path);
  tuneConnection(db, { file: path !== ":memory:" });
  ensureMathFunctions(db);
  return db;
}

/** The SQLite math functions the PB filter compiles to (geoDistance), as PB's SQLite build has them. */
const MATH_FUNCTIONS: Record<string, (x: number) => number> = {
  acos: Math.acos,
  cos: Math.cos,
  sin: Math.sin,
  radians: (degrees) => degrees * Math.PI / 180,
};

/** Connections already given the functions: every store registers them, so the check must be cheap. */
const withFunctions = new WeakSet<DatabaseSync>();

/**
 * Registers the math functions the SQLite bundled with Deno lacks (built without SQLITE_ENABLE_MATH_FUNCTIONS), so
 * filters compile to the same SQL as PB. A function the build already has is left alone. NULL in, NULL out.
 * Also registers fold(), which the text-match operators compile to.
 */
export function ensureMathFunctions(db: DatabaseSync): void {
  if (withFunctions.has(db)) return;
  withFunctions.add(db);
  for (const [name, fn] of Object.entries(MATH_FUNCTIONS)) {
    try {
      db.prepare(`SELECT ${name}(0)`).get();
      continue;
    } catch {
      // missing in this build
    }
    db.function(name, { deterministic: true }, (x) => (x === null ? null : fn(Number(x))));
  }
  db.function("fold", { deterministic: true }, (x) => (x === null ? null : foldText(String(x))));
}

/** Lower case without accents ("Ação" -> "acao"): what `~`/like compare, since SQLite's LIKE folds ASCII only. */
export const foldText = (s: string): string =>
  // deno-lint-ignore no-control-regex
  /^[\x00-\x7f]*$/.test(s) ? s.toLowerCase() : s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/** Prepared statements per connection, by SQL. A cap keeps the IN lists of every size from growing it forever. */
const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
const STATEMENTS_PER_DB = 1000;

/**
 * db.prepare compiles the SQL again on every call, and its memory is SQLite's, which V8 does not see and so does not
 * hurry to collect: a loop that prepares grows the process. Only for get/all/run, never a live iterator, so one
 * statement per SQL can be reused; SQLite re-prepares it by itself after a schema change, and close() finalizes it.
 */
export function prepared(db: DatabaseSync, sql: string): StatementSync {
  let byDb = statements.get(db);
  if (!byDb) statements.set(db, byDb = new Map());
  let stmt = byDb.get(sql);
  if (!stmt) {
    if (byDb.size >= STATEMENTS_PER_DB) byDb.clear();
    byDb.set(sql, stmt = db.prepare(sql));
  }
  return stmt;
}

/** One open tx level: callbacks queued by afterCommit run once the outermost level commits. */
interface Frame {
  db: DatabaseSync;
  afterCommit: (() => void)[];
  /** Callbacks run if this level, or any level around it, rolls back; handed to the parent on release. */
  afterRollback: (() => void)[];
  /** The outermost level of this transaction, where beforeCommit work is queued; undefined on that level. */
  root?: Frame;
  /** Root only: work keyed for dedup, run inside the transaction right before it commits. */
  beforeCommit: Map<string, () => void | Promise<void>>;
  /** Root only: per-transaction state of txState, gone with the frame on commit or rollback. */
  state?: Map<string, unknown>;
  /** A level run without a savepoint (tx with savepoint: false): it shares owner's callbacks and rollback. */
  inline?: boolean;
  /** Inline levels only: the closest level with a BEGIN or SAVEPOINT of its own. */
  owner?: Frame;
  /**
   * The error of an inline level that failed after writing: nothing can undo just that level, so this level refuses
   * to commit (or release) unless it rolls back anyway.
   */
  failed?: unknown;
}

/** The tx frame the current async context runs inside; nested tx() calls see it here. */
const inTx = new AsyncLocalStorage<Frame>();
/** Every connection whose transaction the caller runs inside (a frame knows only its own db). */
const held = new AsyncLocalStorage<ReadonlySet<DatabaseSync>>();
/** Tail of the queue of top-level txs per connection: one shared DatabaseSync can hold only one transaction. */
const queues = new WeakMap<DatabaseSync, Promise<unknown>>();

export interface TxOptions {
  /**
   * Nested calls only. true (the default) opens a SAVEPOINT: a failure undoes this level alone, and a caller may
   * catch it and go on. false runs fn inside the level around it, with no SAVEPOINT, span or frame of its own, for
   * hot paths that never catch a failure of this level: a failure that wrote something can then only roll back the
   * level around, which refuses to commit if someone caught it. Store writes inside such a level skip theirs too.
   * When such a level fails without writing and its error is caught, the afterCommit callbacks it registered stay
   * queued and run when the owning transaction commits (a savepoint's are dropped with it).
   */
  savepoint?: boolean;
}

/**
 * Runs fn in a transaction; nested calls (same async context) use savepoints so hooks can call engine ops, unless
 * the caller asks for none (TxOptions.savepoint). fn is async, so concurrent top-level calls are queued: otherwise a
 * second request would open a savepoint inside the first one's transaction and share its commit or rollback.
 */
export function tx<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T | Promise<T>, opts: TxOptions = {}): Promise<T> {
  const parent = inTx.getStore();
  if (parent?.db === db) {
    if (opts.savepoint === false) return inline(db, fn, parent);
    return traceTx(true, (began) => run(db, fn, parent, true, began));
  }
  const prev = queues.get(db) ?? Promise.resolve();
  // A transaction opened by hand outside tx() (raw BEGIN) still nests as a savepoint.
  const out = traceTx(false, (began) => prev.then(() => run(db, fn, undefined, db.isTransaction, began)));
  queues.set(db, out.catch(() => {}));
  return out;
}

/**
 * The transaction of a store write: a savepoint inside a transaction, none inside a level that asked for none (so the
 * hooks of a hot path's writes skip theirs too). A level the caller opens with tx() keeps its own default.
 */
export function writeTx<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
  const parent = inTx.getStore();
  return tx(db, fn, { savepoint: !(parent?.db === db && parent.inline) });
}

/** fn in one write with no await in it: BEGIN IMMEDIATE, or a savepoint when db is in a transaction already. */
export function txSync<T>(db: DatabaseSync, fn: () => T): T {
  const nested = db.isTransaction;
  db.exec(nested ? "SAVEPOINT sync" : "BEGIN IMMEDIATE");
  try {
    const r = fn();
    db.exec(nested ? "RELEASE sync" : "COMMIT");
    return r;
  } catch (e) {
    db.exec(nested ? "ROLLBACK TO sync; RELEASE sync" : "ROLLBACK");
    throw e;
  }
}

/** Rows written on db since it opened (SQLite total_changes()): whether a failed inline level left a write behind. */
const changes = (db: DatabaseSync) => Number(prepared(db, "SELECT total_changes() AS n").get()!.n);

async function inline<T>(db: DatabaseSync, fn: (db: DatabaseSync) => T | Promise<T>, parent: Frame): Promise<T> {
  const owner = parent.inline ? parent.owner! : parent;
  const before = changes(db);
  try {
    if (parent.inline) return await fn(db);
    // Shares the owner's callbacks: they run, or are dropped, with the owner. Only the marker is new.
    const frame: Frame = { ...owner, root: owner.root ?? owner, inline: true, owner };
    return await inTx.run(frame, () => fn(db));
  } catch (e) {
    // A failed statement writes nothing (SQLite undoes it): only a level that wrote before failing is unsafe.
    if (changes(db) !== before) owner.failed ??= e;
    throw e;
  }
}

/**
 * Runs fn after the transaction around the caller commits, or now outside one; dropped if that level rolls
 * back. What must not leak uncommitted state (realtime events) goes through here.
 */
export function afterCommit(db: DatabaseSync, fn: () => void): void {
  const frame = inTx.getStore();
  if (frame?.db === db) frame.afterCommit.push(fn);
  else fn();
}

/**
 * Runs fn once the transaction level around the caller rolls back (its own savepoint or any level above it that
 * later fails, commit included); dropped once the outermost level commits. Outside a transaction it never runs.
 * Undo of side effects made outside the db (uploaded files) goes through here.
 */
export function afterRollback(db: DatabaseSync, fn: () => void): void {
  const frame = inTx.getStore();
  if (frame?.db === db) frame.afterRollback.push(fn);
}

/**
 * Queues fn to run inside the transaction around the caller, once, right before the outermost level commits; later
 * calls with the same key while it is pending are dropped. Derived data that many writes of one transaction touch
 * (a summary per parent) is recomputed once instead of once per write. Outside a transaction fn runs now. Work queued
 * by fn runs in the same flush; a rollback drops the queue.
 */
export async function beforeCommit(db: DatabaseSync, key: string, fn: () => void | Promise<void>): Promise<void> {
  const frame = inTx.getStore();
  if (frame?.db !== db) return await fn();
  const root = frame.root ?? frame;
  if (!root.beforeCommit.has(key)) root.beforeCommit.set(key, fn);
}

/**
 * State that lives exactly as long as the transaction around the caller: the same object for every call with this key
 * inside it, a fresh one after it commits or rolls back (a rollback cannot leak it into the next transaction).
 * Outside a transaction every call gets a fresh object. Pairs with beforeCommit: marks accumulate here, the queued
 * work reads them.
 */
export function txState<T>(db: DatabaseSync, key: string, init: () => T): T {
  const frame = inTx.getStore();
  if (frame?.db !== db) return init();
  const root = frame.root ?? frame;
  const state = (root.state ??= new Map());
  if (!state.has(key)) state.set(key, init());
  return state.get(key) as T;
}

/** Above this many rounds the queued work keeps queueing itself: a bug, not a big transaction. */
const BEFORE_COMMIT_ROUNDS = 100;

async function drainBeforeCommit(frame: Frame): Promise<void> {
  for (let round = 0; frame.beforeCommit.size; round++) {
    if (round >= BEFORE_COMMIT_ROUNDS) throw new Error("beforeCommit: work keeps queueing itself");
    const fns = [...frame.beforeCommit];
    frame.beforeCommit.clear();
    // A span per key: the derived rewrites run after the caller's code, so without one their time shows as the
    // request's self time.
    for (const [key, fn] of fns) {
      await traced("db.beforeCommit", { kind: SpanKind.internal, attributes: { "db.before_commit.key": key } }, fn);
    }
  }
}

async function run<T>(
  db: DatabaseSync,
  fn: (db: DatabaseSync) => T | Promise<T>,
  parent: Frame | undefined,
  nested: boolean,
  began: () => void,
): Promise<T> {
  began();
  const span = currentSpan();
  const frame: Frame = {
    db,
    afterCommit: [],
    afterRollback: [],
    root: parent ? parent.root ?? parent : undefined,
    beforeCommit: new Map(),
  };
  const sp = `sp_${crypto.randomUUID().replaceAll("-", "")}`;
  // Lock wait (BEGIN IMMEDIATE's busy wait on another connection) and lock hold, per transaction: what tells who made
  // a "database is locked" wait, since SQLite never says who holds the lock.
  const asked = performance.now();
  try {
    db.exec(nested ? `SAVEPOINT ${sp}` : "BEGIN IMMEDIATE");
  } finally {
    if (!nested) span?.setAttribute("db.tx.lock_wait_ms", ms(performance.now() - asked));
  }
  const locked = performance.now();
  const released = () => {
    if (nested) return;
    const hold = performance.now() - locked;
    span?.setAttribute("db.tx.hold_ms", ms(hold));
    if (hold > LONG_HOLD_MS) {
      const who = span?.trace?.rootSpan?.name ?? "outside a trace";
      console.warn(`db: a write transaction held the lock for ${Math.round(hold)} ms (${who})`);
    }
  };
  // A transaction is an entry point: what another thread committed before it began invalidates this thread's caches.
  if (!nested) syncExternalCommits(db);
  let out: T;
  try {
    const holding = new Set(held.getStore() ?? []).add(db);
    out = await held.run(holding, () =>
      inTx.run(frame, async () => {
        if (!nested) beginGuard?.(db);
        const r = await fn(db);
        // The outermost level flushes its queued work while the transaction is still open.
        if (!frame.root) await drainBeforeCommit(frame);
        if (!nested && commitGuard) await commitGuard(db);
        return r;
      }));
    if (frame.failed !== undefined) {
      throw new Error(
        "tx: a level run without a savepoint failed after writing and its error was caught; it cannot be undone alone, " +
          "so the transaction rolls back (open that level with a savepoint to catch its failures)",
        { cause: frame.failed },
      );
    }
    db.exec(nested ? `RELEASE ${sp}` : "COMMIT");
    released();
  } catch (e) {
    try {
      db.exec(nested ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : "ROLLBACK");
    } finally {
      released();
      for (const f of frame.afterRollback) f();
    }
    throw e;
  }
  // Under a hand-opened BEGIN the commit is not ours to see, so callbacks run when this level releases.
  if (parent) {
    parent.afterCommit.push(...frame.afterCommit);
    parent.afterRollback.push(...frame.afterRollback);
  } else {
    if (frame.afterCommit.length) span?.addEvent("afterCommit", { callbacks: frame.afterCommit.length });
    for (const f of frame.afterCommit) f();
  }
  return out;
}

/** Whether the caller runs inside a transaction (any level) on db. */
export function inTransaction(db: DatabaseSync): boolean {
  return inTx.getStore()?.db === db;
}

/** Whether the caller runs inside a transaction of db at any depth, under transactions of other connections too. */
export function holdsTransaction(db: DatabaseSync): boolean {
  return held.getStore()?.has(db) ?? false;
}

/** Whether the caller runs inside a transaction on any connection. */
export function inAnyTransaction(): boolean {
  return inTx.getStore() !== undefined;
}

/**
 * Runs right before the outermost level of every transaction commits, on every connection; throwing rolls it back.
 * The queue's fence: a job that lost its lease cannot commit (see src/queue/fence.ts). One guard per process.
 */
type CommitGuard = (db: DatabaseSync) => void | Promise<void>;
let commitGuard: CommitGuard | undefined;

export function setCommitGuard(fn: CommitGuard | undefined): void {
  commitGuard = fn;
}

/**
 * Runs right after the outermost BEGIN, inside it: the queue renews a job's lease there too (a transaction longer
 * than the lease would otherwise fail at every try). Throwing rolls it back.
 */
let beginGuard: ((db: DatabaseSync) => void) | undefined;

export function setBeginGuard(fn: ((db: DatabaseSync) => void) | undefined): void {
  beginGuard = fn;
}

/** PB-style 15-char lowercase alnum id. */
export function newId(): string {
  const a = "abcdefghijklmnopqrstuvwxyz0123456789";
  const b = crypto.getRandomValues(new Uint8Array(15));
  return Array.from(b, (x) => a[x % a.length]).join("");
}
