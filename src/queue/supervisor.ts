/**
 * The supervisor (§1, §3, §16 N2/N5): claims, renews, acks and times out jobs on a connection of its own, and hands
 * them to executors (subprocesses); it never runs a handler. In a serve it is a thread (supervisor_thread.ts) and also
 * claims the service calls the main thread answers, ticks the scheduler, checkpoints the WAL and relays the outbox; in
 * the `worker` command it is the main thread. Every queue statement of a serve runs here, never on the HTTP thread.
 */
import type { DatabaseSync } from "node:sqlite";
import { hostname } from "node:os";
import { openDb } from "../core/db.ts";
import { argvFor, type Launch } from "./launch.ts";
import {
  BEAT_MS,
  beatNode,
  ensureNodeTables,
  eventsAfter,
  lastEventSeq,
  type OutboxEvent,
  removeNode,
} from "./nodes.ts";
import { type CatalogEntry, encode, type FromExecutor, lines, MARK, type ToExecutor } from "./protocol.ts";
import { fileId, isOrphan, readMarker, removeMarker, sameFileId } from "./restore_marker.ts";
import { enqueueDue, truncateDue } from "./scheduler.ts";
import {
  ack,
  canceledRunning,
  claimable,
  type ClaimFilter,
  claimJob,
  ensureJobsTable,
  heartbeat,
  insertJob,
  type JobDefaults,
  jobDefaults,
  nack,
  type Outcome,
  type Owner,
  release,
  requeue,
} from "./table.ts";
import { checkpoint, walBytes } from "./wal.ts";
import type { JobRow, QueueName, ScheduleDef } from "./types.ts";

export interface SupervisorOptions {
  kind: "serve" | "worker";
  nodeId: string;
  dbPath: string;
  auxPath: string;
  storageDir?: string;
  dataDir?: string;
  setup?: string;
  /** Slots per queue; 0 leaves the queue to other nodes. */
  concurrency: { normal: number; heavy: number };
  /** How to start executors, or why it cannot (shown in the health). */
  launch: Launch | { error: string };
  /**
   * How long the long executor may sit with no job before it stops (it takes a hundred megabytes); it comes up again
   * for the next one. 0 or unset: it starts with the node and stays.
   */
  idleMs?: number;
  /** The serve's records and topics to publish (from the outbox). */
  events?: (events: OutboxEvent[]) => void;
  /** The data dir was swapped or is being restored by another node: the process must go (§16 N6). */
  restoring?: (why: string) => void;
  /** A scheduler tick failed: the scheduler service crashed (its manager restarts it). */
  schedulerError?: (error: string) => void;
}

/** What the main thread keeps current on the supervisor (services, schedules, timezone). */
export interface SupervisorState {
  /** The scheduler service is up on this serve: the minute tick enqueues the due schedules. */
  scheduling: boolean;
  schedules: ScheduleDef[];
  timezone: string;
  /** Job defaults for scheduled jobs: name -> queue and tries (what the serve's app knows). */
  defs: Record<string, JobDefaults>;
}

type Slot = "normal" | "isolated" | "heavy";

interface Inflight {
  row: JobRow;
  owner: Owner;
  slot: Slot;
  start: number;
  lastBeat: number;
  proc?: Proc;
  /** Lost its lease: whatever it reports is dropped. */
  lost: boolean;
  /** Why it was aborted, and when (the kill comes KILL_GRACE_MS later). */
  aborted?: { reason: "timeout" | "canceled" | "lost" | "shutdown"; at: number };
  /** Settled (acked, nacked or given back). */
  settled: boolean;
  /** The ack/nack not written yet (the db was busy): retried, the lease still renewed, until it lands (R1). */
  pending?: () => void;
  traceId?: string;
}

const KILL_GRACE_MS = 5_000;
/** How long an exited executor's stdout may still drain before its exit is handled. */
const DRAIN_MS = 2_000;
const IDLE_MS = 1_000;
const OUTBOX_POLL_MS = 50;

/** A running executor subprocess. */
export class Proc {
  readonly child: Deno.ChildProcess;
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly ready: Promise<CatalogEntry[]>;
  readonly exited: Promise<Deno.CommandStatus>;
  killed = false;
  /** Came up (sent its catalog): a death before that is a launch failure, not a job's crash (R2). */
  up = false;

  constructor(launch: Launch, args: string[], onMessage: (m: FromExecutor) => void) {
    const child = new Deno.Command(launch.cmd, {
      args,
      env: launch.env,
      stdin: "piped",
      stdout: "piped",
      stderr: "inherit",
    }).spawn();
    this.child = child;
    this.#writer = child.stdin.getWriter();
    const { promise, resolve: ready, reject: fail } = Promise.withResolvers<CatalogEntry[]>();
    this.ready = promise;
    const read = (async () => {
      for await (const line of lines(child.stdout)) {
        // A job's own write to stdout without a newline glues itself in front of the next report: the report still counts.
        const at = line.indexOf(MARK);
        if (at < 0) {
          if (line.trim()) console.error(line);
          continue;
        }
        if (at > 0) console.error(line.slice(0, at));
        let m: FromExecutor;
        try {
          m = JSON.parse(line.slice(at + MARK.length)) as FromExecutor;
        } catch {
          console.error("queue: unreadable executor line:", line.slice(0, 200));
          continue;
        }
        if (m.t === "ready") (this.up = true, ready(m.catalog));
        else if (m.t === "fatal") fail(new Error(m.error));
        else onMessage(m);
      }
    })().catch(() => {}).finally(() => fail(new Error("executor exited before it was ready")));
    // The exit counts once its last reports are read: a job that reported and exited is done, not crashed. A grandchild
    // holding the pipe open must not hold the exit back, hence the cap.
    this.exited = child.status.then(async (s) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([read, new Promise((r) => (timer = setTimeout(r, DRAIN_MS)))]);
      clearTimeout(timer);
      return s;
    });
    this.ready.catch(() => {});
  }

  send(m: ToExecutor): void {
    this.#writer.write(new TextEncoder().encode(encode(m))).catch(() => {});
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    try {
      this.child.kill("SIGKILL");
    } catch { /* already gone */ }
  }

  async close(): Promise<void> {
    await this.#writer.close().catch(() => {});
  }
}

export class Supervisor {
  readonly db: DatabaseSync;
  readonly aux: DatabaseSync;
  readonly #o: SupervisorOptions;
  readonly #inflight = new Map<string, Inflight>();
  readonly #fileId: string | null;
  readonly #started = Date.now();
  #state: SupervisorState = { scheduling: false, schedules: [], timezone: "UTC", defs: {} };
  #catalog: CatalogEntry[] = [];
  #normal?: Proc;
  /** When the long executor was last seen with a job, or coming up: what idleMs counts from. */
  #normalUsed = 0;
  /** It just died: no other one until the pause passes. */
  #resting = false;
  /** An idle one told to stop, not gone yet. */
  #leaving?: Promise<void>;
  #stopping = false;
  /** Executors that died before ready, in a row: the relaunch waits 1 s · 2^n (at most 60 s); reset once one is up. */
  #launchFails = 0;
  /** Why the executors did not come up, while the boot retries (shown in the health). */
  #bootError?: string;
  #launchHold = 0;
  #paused = false;
  #orphanWarned = false;
  #timers: ReturnType<typeof setInterval>[] = [];
  #wakeResolve?: () => void;
  #lastVersion = -1;
  #outboxSeq = 0;
  #lastMinute = 0;
  #wal: Record<string, unknown> = {};
  #launchError: string | null;
  #loop?: Promise<void>;

  constructor(o: SupervisorOptions) {
    this.#o = o;
    this.db = openDb(o.dbPath);
    this.aux = openDb(o.auxPath);
    ensureJobsTable(this.db);
    ensureNodeTables(this.aux);
    this.#fileId = fileId(o.dbPath);
    this.#launchError = "error" in o.launch ? o.launch.error : null;
  }

  get catalog(): CatalogEntry[] {
    return this.#catalog;
  }

  update(s: Partial<SupervisorState>): void {
    this.#state = { ...this.#state, ...s };
    this.wake();
  }

  wake(): void {
    this.#wakeResolve?.();
  }

  #queues(): QueueName[] {
    const q: QueueName[] = [];
    if (this.#o.concurrency.normal > 0 && !this.#launchError) q.push("normal");
    if (this.#o.concurrency.heavy > 0 && !this.#launchError) q.push("heavy");
    return q;
  }

  async start(): Promise<void> {
    const wantsExecutors = this.#o.concurrency.normal > 0 || this.#o.concurrency.heavy > 0;
    if (wantsExecutors && !this.#launchError) await this.#boot();
    else if (this.#launchError && wantsExecutors) {
      console.error(`queue: executors unavailable: ${this.#launchError}`);
    }
    if (this.#o.kind === "serve") this.#outboxSeq = lastEventSeq(this.aux);
    this.#beatNode();
    this.#timers.push(setInterval(() => this.#beatNode(), BEAT_MS));
    this.#timers.push(setInterval(() => this.#beatJobs(), 1_000));
    if (this.#o.kind === "serve") {
      this.#timers.push(setInterval(() => this.#outboxTick(), OUTBOX_POLL_MS));
      this.#timers.push(setInterval(() => this.#minuteTick(), 1_000));
    }
    this.#loop = this.#claimLoop();
  }

  /**
   * The catalog, then the long executor when it always runs (see idleMs). A setup that fails (a broken deploy) is
   * retried with the launch backoff and claims nothing meanwhile: no job spends a try on it (R2).
   */
  async #boot(): Promise<void> {
    try {
      this.#catalog = await this.#listCatalog();
      this.#launchFails = 0;
      this.#bootError = undefined;
    } catch (e) {
      const delay = this.#backOff();
      this.#bootError = (e as Error).message;
      console.error(`queue: executors did not start (${this.#bootError}); next try in ${delay} ms`);
      if (!this.#stopping) setTimeout(() => !this.#stopping && void this.#boot(), delay);
      return;
    }
    // One that does not come up is started again by the claim loop, after its backoff.
    if (this.#o.concurrency.normal > 0 && !this.#o.idleMs && !this.#stopping) {
      await this.#startNormal().catch((e) => console.error("queue:", e.message));
    }
    this.wake();
  }

  async #listCatalog(): Promise<CatalogEntry[]> {
    const l = this.#o.launch as Launch;
    const p = new Proc(l, argvFor(l, this.#args("list")), () => {});
    try {
      return await p.ready;
    } finally {
      await p.close();
      await p.exited;
    }
  }

  #args(kind: "normal" | "heavy" | "list") {
    const o = this.#o;
    return { kind, db: o.dbPath, aux: o.auxPath, storage: o.storageDir, dataDir: o.dataDir, setup: o.setup };
  }

  async #startNormal(): Promise<void> {
    const l = this.#o.launch as Launch;
    const p = new Proc(l, argvFor(l, this.#args("normal")), (m) => this.#onDone(m));
    this.#normal = p;
    void p.exited.then(() => this.#normalExited(p));
    try {
      await p.ready;
      this.#bootError = undefined;
    } catch (e) {
      // Jobs wait while it does not come up: the health says why, as it does for a boot that failed.
      if (!this.#stopping) this.#bootError = (e as Error).message;
      throw e;
    }
    this.wake();
  }

  /** Brings the long executor up: at once when it always runs, else only for a job it could claim now. */
  #wantNormal(): void {
    if (this.#normal || this.#resting || this.#o.concurrency.normal <= 0 || !this.#catalog.length) return;
    if (this.#o.idleMs && !claimable(this.db, this.#filter("normal", false), Date.now())) return;
    this.#startNormal().catch((e) => !this.#stopping && console.error("queue:", e.message));
  }

  /**
   * Stops the long executor once it sat idle for idleMs. It leaves #normal in the same turn that saw it with no job
   * and claims dispatch in one turn too, so no job is ever sent to one that is leaving; the next job brings up another.
   */
  #restNormal(): void {
    const p = this.#normal;
    if (!this.#o.idleMs || !p) return;
    const now = Date.now();
    if (!p.up || this.#count("normal")) this.#normalUsed = now;
    else if (now - this.#normalUsed >= this.#o.idleMs) {
      this.#normal = undefined;
      const left = this.#leaving = this.#closeProc(p).finally(() => {
        if (this.#leaving === left) this.#leaving = undefined;
      });
    }
  }

  /** Ends an executor with no job in it: its stdin closes, which it leaves on; killed if it does not in 2 s. */
  async #closeProc(p: Proc): Promise<void> {
    // Still loading, it would only read that once up: it holds nothing, so it goes at once.
    if (!p.up) p.kill();
    void p.close();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p.exited, new Promise((r) => (timer = setTimeout(r, 2_000)))]);
    clearTimeout(timer);
    p.kill();
  }

  /** The long executor died (or was killed for a stuck job): its jobs are given back quarantined (§16 N5). */
  #normalExited(p: Proc): void {
    // It was told to stop, with no job in it.
    if (this.#normal !== p) return;
    this.#normal = undefined;
    const delay = this.#launchFailed(p);
    for (const f of this.#inflight.values()) {
      if (f.proc !== p || f.settled) continue;
      this.#gone(
        f,
        delay,
        (out, now) => requeue(this.db, f.owner, "The executor it ran in stopped.", out, now, true, false, this.#deaths),
      );
    }
    this.#resting = true;
    setTimeout(() => {
      this.#resting = false;
      this.wake();
    }, Math.max(1_000, delay));
    this.wake();
  }

  /**
   * Settles a job whose process is gone. `died` writes it when the process did come up and nobody had aborted the job:
   * what a death means depends on whether it ran alone.
   */
  #gone(f: Inflight, delay: number, died: (out: Outcome, now: number) => void): void {
    if (f.lost) return this.#drop(f);
    const out = { node: this.#o.nodeId, start: f.start };
    const now = Date.now();
    this.#finalize(f, () => {
      if (f.aborted?.reason === "timeout") {
        nack(this.db, f.owner, "Timed out and was killed.", "timeout", out, now, { deaths: this.#deaths });
      } else if (f.aborted?.reason === "canceled") nack(this.db, f.owner, "Canceled.", "canceled_running", out, now);
      else if (!f.proc!.up) release(this.db, f.owner, "Its executor did not start.", out, now, delay);
      else died(out, now);
    });
  }

  /** It lost its lease: another run owns the job now, so nothing is written. */
  #drop(f: Inflight): void {
    f.settled = true;
    this.#inflight.delete(f.row.id);
  }

  #deaths = (name: string) => this.#catalog.find((c) => c.name === name)?.onDeath;

  #names(q: "normal" | "heavy"): string[] {
    return this.#catalog.filter((c) => c.queue === q).map((c) => c.name);
  }

  #filter(queue: QueueName, isolate: boolean): ClaimFilter {
    return { queue, names: this.#names(queue), isolate, deaths: this.#deaths };
  }

  #count(slot: Slot): number {
    let n = 0;
    for (const f of this.#inflight.values()) if (f.slot === slot) n++;
    return n;
  }

  /** Claims while slots are free; sleeps IDLE_MS or until woken. */
  async #claimLoop(): Promise<void> {
    while (!this.#stopping) {
      let took = false;
      try {
        if (!this.#paused && this.#restoreCheck()) took = this.#claimRound();
      } catch (e) {
        if (!isBusy(e)) console.error("queue claim:", e);
      }
      if (took) continue;
      await new Promise<void>((r) => {
        const t = setTimeout(r, IDLE_MS);
        this.#wakeResolve = () => (clearTimeout(t), r());
      });
      this.#wakeResolve = undefined;
    }
  }

  #claimRound(): boolean {
    // Executors keep failing to start: no claim until the backoff passes (the jobs stay pending, tries intact).
    if (Date.now() < this.#launchHold || this.#launchError) return false;
    const { normal, heavy } = this.#o.concurrency;
    const slots: [Slot, QueueName, number][] = [
      // Only once it is up: a job claimed earlier would spend its own time limit on the start.
      ["normal", "normal", this.#normal?.up ? normal : 0],
      // One quarantine slot: a job given back after a crash runs alone, which tells the culprit (§16 N5).
      ["isolated", "normal", Math.min(1, normal)],
      ["heavy", "heavy", heavy],
    ];
    let took = false;
    this.#wantNormal();
    for (const [slot, queue, max] of slots) {
      if (this.#count(slot) >= max) continue;
      const filter = this.#filter(queue, slot === "isolated");
      const row = claimJob(this.db, filter, this.#o.nodeId, Date.now());
      if (row) (this.#dispatch(row, slot), took = true);
    }
    // After the claims: a job due now goes to the executor still up.
    if (!took) this.#restNormal();
    return took;
  }

  #dispatch(row: JobRow, slot: Slot): void {
    const now = Date.now();
    const f: Inflight = {
      row,
      owner: { id: row.id, leaseId: row.leaseId! },
      slot,
      start: now,
      lastBeat: now,
      lost: false,
      settled: false,
    };
    this.#inflight.set(row.id, f);
    if (slot === "normal") {
      f.proc = this.#normal;
      this.#normal!.send({ t: "run", job: row });
      return;
    }
    const l = this.#o.launch as Launch;
    const p = new Proc(l, argvFor(l, this.#args("heavy")), (m) => this.#onDone(m));
    f.proc = p;
    p.ready.then(() => p.send({ t: "run", job: row })).catch(() => {});
    void p.exited.then((status) => {
      // A process of its own that ended without reporting: it crashed, and it was the only job in it.
      if (f.settled) return;
      // The exit says which death it was (a signal: killed from outside, OOM; a code: it stopped by itself).
      const how = status.signal ? `signal ${status.signal}` : `exit code ${status.code}`;
      this.#gone(
        f,
        f.lost ? 0 : this.#launchFailed(p),
        (out, now) =>
          nack(this.db, f.owner, `The process running it died (${how}).`, "crashed", out, now, {
            deaths: this.#deaths,
          }),
      );
      this.wake();
    });
  }

  #onDone(m: FromExecutor): void {
    if (m.t !== "done") return;
    const f = this.#inflight.get(m.id);
    if (!f || f.settled || f.owner.leaseId !== m.leaseId) return;
    if (f.slot !== "normal") void f.proc?.close();
    if (f.lost || m.lost) this.#drop(f);
    else {
      const out = { node: this.#o.nodeId, start: f.start, traceId: m.traceId };
      const now = Date.now(), aborted = f.aborted?.reason;
      const canceled = aborted === "canceled" || m.code === "canceled_running";
      const code = canceled ? "canceled_running" : aborted === "timeout" ? "timeout" : m.code ?? "handler";
      this.#finalize(f, () => {
        if (m.suspect && aborted !== "canceled") {
          requeue(this.db, f.owner, m.suspect, out, now, true, false, this.#deaths);
        } else if (m.ok) ack(this.db, f.owner, out, now, m.keepDone);
        else {
          nack(this.db, f.owner, m.error ?? (canceled ? "Canceled." : "failed"), code, out, now, {
            final: m.code === "unknown_job",
            deaths: this.#deaths,
          });
        }
      });
    }
    this.wake();
  }

  /** Renews leases, turns a cancel flag into an abort, times jobs out and kills what ignored its abort. */
  #beatJobs(): void {
    const now = Date.now();
    // Every beat: a lease renewal is too far apart for a cancel.
    let asked = new Set<string>();
    try {
      if (this.#inflight.size) asked = canceledRunning(this.db);
    } catch { /* busy: the next beat */ }
    for (const f of this.#inflight.values()) {
      if (f.pending) {
        // Its outcome waits for the db: the lease is kept so nobody runs it again meanwhile.
        if (now - f.lastBeat < f.row.leaseMs / 3) continue;
        try {
          if (!heartbeat(this.db, f.owner, now)) this.#inflight.delete(f.row.id);
          f.lastBeat = now;
        } catch { /* busy: the next beat */ }
        continue;
      }
      if (f.settled) continue;
      if (asked.has(f.row.id)) this.#abort(f, "canceled");
      if (!f.lost && now - f.lastBeat >= f.row.leaseMs / 3) {
        try {
          const r = heartbeat(this.db, f.owner, now);
          f.lastBeat = now;
          if (!r) {
            f.lost = true;
            this.#abort(f, "lost");
          } else if (r.cancel) this.#abort(f, "canceled");
        } catch (e) {
          // BUSY is "try again" (§16 B2): two renewals of slack before the lease lapses.
          if (!isBusy(e)) console.error("queue heartbeat:", e);
        }
      }
      if (!f.aborted && now - f.start > f.row.timeoutMs) this.#abort(f, "timeout");
      // A canceled job causes no more effects, so there is no hurry: in the shared executor it is only killed past its
      // own time limit. It keeps its slot meanwhile.
      const patient = f.aborted?.reason === "canceled" && f.slot === "normal";
      const kill = patient
        ? now - f.start > f.row.timeoutMs + KILL_GRACE_MS
        : !!f.aborted && now - f.aborted.at > KILL_GRACE_MS;
      // The long executor is shared: killing it gives its other jobs back, quarantined.
      if (kill && f.proc && !f.proc.killed) f.proc.kill();
    }
  }

  /** Accounts an executor's exit: the backoff to wait when it never came up, 0 when it did. */
  #launchFailed(p: Proc): number {
    if (p.up) {
      this.#launchFails = 0;
      return 0;
    }
    const delay = this.#backOff();
    if (this.#launchFails === 1 || this.#launchFails % 5 === 0) {
      console.error(
        `queue: an executor died before it was ready (${this.#launchFails} in a row); next try in ${delay} ms`,
      );
    }
    return delay;
  }

  #backOff(): number {
    const delay = Math.min(60_000, 1_000 * 2 ** this.#launchFails++);
    this.#launchHold = Date.now() + delay;
    return delay;
  }

  #abort(f: Inflight, reason: NonNullable<Inflight["aborted"]>["reason"]): void {
    if (f.aborted) return;
    f.aborted = { reason, at: Date.now() };
    f.proc?.send({ t: "abort", id: f.row.id, reason });
  }

  // --- the serve's part: scheduler, WAL, outbox --------------------------------------------------

  /** Every minute: the schedules due, and the WAL checkpoints (§5). */
  #minuteTick(): void {
    const now = Date.now();
    const minute = now - (now % 60_000);
    if (minute === this.#lastMinute || this.#paused || this.#stopping) return;
    this.#lastMinute = minute;
    const tz = this.#state.timezone || "UTC";
    // The WAL checkpoints belong to the node, not to the scheduler service (§5).
    if (!this.#state.scheduling) return this.#checkpoint(now);
    try {
      enqueueDue(this.db, this.#state.schedules, now, tz, (s) => ({
        ...jobDefaults(this.#state.defs[s.job]),
        name: s.job,
        payload: s.payload ?? null,
      }));
      this.wake();
    } catch (e) {
      console.error("queue scheduler:", e);
      this.#o.schedulerError?.((e as Error).message);
    }
    this.#checkpoint(now);
  }

  #checkpoint(now: number): void {
    const { dbPath, auxPath } = this.#o;
    try {
      checkpoint([[this.db, dbPath], [this.aux, auxPath]], truncateDue(now));
      this.#wal = { at: now, dataBytes: walBytes(dbPath), auxBytes: walBytes(auxPath) };
    } catch (e) {
      this.#wal = { at: now, error: (e as Error).message };
    }
  }

  #outboxTick(): void {
    if (!this.#o.events || this.#stopping) return;
    try {
      const batch = eventsAfter(this.aux, this.#outboxSeq);
      if (!batch.length) return;
      this.#outboxSeq = batch[batch.length - 1].seq;
      this.#o.events(batch.map((b) => b.event));
    } catch { /* the aux db is busy: next tick */ }
  }

  // --- node, restore, stop --------------------------------------------------------------------------------------

  /** False (and the restoring callback) when the data dir is being or was swapped (§16 N6, §17). */
  #restoreCheck(): boolean {
    if (!sameFileId(this.#o.dbPath, this.#fileId)) {
      this.#paused = true;
      this.#o.restoring?.("the data dir was swapped");
      return false;
    }
    const m = readMarker(this.#o.dataDir);
    if (m && !isOrphan(m) && m.owner !== this.#o.nodeId) {
      this.#paused = true;
      this.#o.restoring?.(`a restore is running (${m.key})`);
      return false;
    }
    if (m && m.owner === this.#o.nodeId) return false;
    if (m) {
      // An orphan (the restore died mid-way): nothing is claimed over a data dir in an unknown state (R8). A serve
      // clears it once data.db passes quick_check; a worker waits for that, it does not exit.
      if (this.#o.kind !== "serve") return false;
      try {
        const r = this.db.prepare("PRAGMA quick_check").get() as { quick_check: string };
        if (r.quick_check !== "ok") {
          if (!this.#orphanWarned) {
            console.error(`queue: a restore (${m.key}) stopped mid-way; data.db fails quick_check`);
          }
          this.#orphanWarned = true;
          return false;
        }
      } catch {
        return false;
      }
      removeMarker(this.#o.dataDir!);
      console.error(`queue: the orphaned restore marker of ${m.key} was cleared (data.db passes quick_check)`);
    }
    return true;
  }

  #beatNode(): void {
    this.#restoreCheck();
    const queues = this.#queues();
    const handlers = [...new Set(this.#catalog.map((c) => c.name))];
    try {
      beatNode(this.aux, {
        id: this.#o.nodeId,
        kind: this.#o.kind,
        pid: Deno.pid,
        host: hostname(),
        queues,
        handlers,
        started: this.#started,
        beat: Date.now(),
        info: {
          concurrency: this.#o.concurrency,
          running: this.#inflight.size,
          ...(this.#launchError || this.#bootError ? { executorError: this.#launchError ?? this.#bootError } : {}),
          ...(this.#o.kind === "serve" ? { wal: this.#wal } : {}),
        },
      });
    } catch { /* busy aux: the next beat */ }
  }

  /**
   * Writes a job's outcome. A busy db never drops it (R1): it is retried every 100 ms while #beatJobs keeps the lease,
   * until it lands or the lease is lost (another node took the job: then the fenced write would change nothing).
   */
  #finalize(f: Inflight, write: () => void): void {
    f.settled = true;
    f.pending = write;
    this.#flush(f);
  }

  #flush(f: Inflight): void {
    if (!f.pending || !this.#inflight.has(f.row.id)) return;
    try {
      f.pending();
    } catch (e) {
      if (isBusy(e)) {
        setTimeout(() => this.#flush(f), 100);
        return;
      }
      console.error("queue:", (e as Error).message);
    }
    f.pending = undefined;
    this.#inflight.delete(f.row.id);
    this.wake();
  }

  /** Runs a statement on the supervisor's connection; a busy db is logged, never thrown into a callback. */
  #safe(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      console.error("queue:", (e as Error).message);
    }
  }

  /** Enqueues on the supervisor's connection (the serve main thread never writes the queue outside a request tx). */
  enqueueRaw(j: Parameters<typeof insertJob>[1]): JobRow {
    const r = insertJob(this.db, j, Date.now());
    this.wake();
    return r.row;
  }

  /**
   * Stops claiming, waits for what runs (at most graceMs), gives back what is left and stops the executors. The
   * node row goes, so the health does not count it as dead.
   */
  async stop(graceMs = 30_000): Promise<void> {
    if (this.#stopping) return;
    this.#stopping = true;
    this.wake();
    for (const t of this.#timers) clearInterval(t);
    const until = Date.now() + graceMs;
    // Outcomes still waiting for a busy db count as running: their write must land before the connection goes.
    while ([...this.#inflight.values()].some((f) => !f.settled || f.pending) && Date.now() < until) {
      this.#beatJobs();
      await new Promise((r) => setTimeout(r, 100));
    }
    const now = Date.now();
    for (const f of this.#inflight.values()) {
      if (f.settled || f.lost) continue;
      f.settled = true;
      this.#safe(() =>
        requeue(this.db, f.owner, "The node stopped.", { node: this.#o.nodeId, start: f.start }, now, false, true)
      );
      f.proc?.kill();
    }
    this.#inflight.clear();
    const p = this.#normal;
    this.#normal = undefined;
    await Promise.all([p && this.#closeProc(p), this.#leaving]);
    await this.#loop;
    this.#safe(() => removeNode(this.aux, this.#o.nodeId));
    this.db.close();
    this.aux.close();
  }
}

const isBusy = (e: unknown) => /locked|busy/i.test((e as Error).message);
