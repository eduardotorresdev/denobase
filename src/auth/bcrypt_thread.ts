import bcrypt from "bcrypt";
import { tooManyRequests } from "../core/errors.ts";

/**
 * The thread bcrypt runs on. A check takes ~90 ms of CPU: on the main thread, twenty logins at once stop every other
 * request for almost two seconds. One worker, started by the first password and stopped when idle; logins queue in it.
 */

export type BcryptJob =
  | { op: "hash"; plain: string; cost: number }
  | { op: "compare"; plain: string; hash: string };
export interface BcryptRequest {
  id: number;
  job: BcryptJob;
}
export type BcryptResponse =
  | { id: number; ok: true; value: string | boolean }
  | { id: number; ok: false; message: string };

/** One job on the thread this is called from. */
export function runBcrypt(job: BcryptJob): Promise<string | boolean> {
  return job.op === "hash" ? bcrypt.hash(job.plain, job.cost) : bcrypt.compare(job.plain, job.hash);
}

// The same way the thumb pool starts its workers: relative to this module, which is an https URL under JSR.
const WORKER = new URL("./bcrypt_worker.ts", import.meta.url);

const RETRY_MS = 5 * 60_000;

export interface BcryptThreadOptions {
  worker?: URL;
  /** The worker costs 25 to 43 MB: without a password for this long it goes. */
  idleMs?: number;
  /** One job, the worker's own start included; past it the worker is given up for lost. */
  timeoutMs?: number;
  /** Jobs waiting behind the running one; the next is refused with 429. */
  maxWaiting?: number;
}

interface Pending extends PromiseWithResolvers<string | boolean> {
  id: number;
  job: BcryptJob;
}

export class BcryptThread {
  readonly #opts: Required<BcryptThreadOptions>;
  #worker: Worker | null = null;
  #busy: Pending | null = null;
  #queue: Pending[] = [];
  #nextId = 1;
  /** The running job's deadline, or the idle stop when nothing runs. */
  #timer?: ReturnType<typeof setTimeout>;
  #answered = false;
  /** Until when passwords stay on this thread, after a worker that never answered. */
  #retryAt = 0;
  /** Workers started so far; for tests. */
  spawned = 0;

  constructor(opts: BcryptThreadOptions = {}) {
    this.#opts = { worker: WORKER, idleMs: 30_000, timeoutMs: 10_000, maxWaiting: 50, ...opts };
  }

  get running(): boolean {
    return this.#worker !== null;
  }

  run(job: BcryptJob): Promise<string | boolean> {
    if (Date.now() < this.#retryAt) return runBcrypt(job);
    if (this.#queue.length >= this.#opts.maxWaiting) return Promise.reject(tooManyRequests());
    const p: Pending = { id: this.#nextId++, job, ...Promise.withResolvers<string | boolean>() };
    // A new password is hashed inside the write transaction of its record: it goes ahead of the logins, so a burst of
    // them does not hold every other write.
    const at = job.op === "hash" ? this.#queue.findIndex((q) => q.job.op !== "hash") : -1;
    if (at < 0) this.#queue.push(p);
    else this.#queue.splice(at, 0, p);
    this.#pump();
    return p.promise;
  }

  /** Stops the worker; what was still in it finishes on this thread. */
  close(): void {
    const left = this.#busy ? [this.#busy, ...this.#queue] : this.#queue;
    this.#busy = null;
    this.#queue = [];
    this.#stop();
    left.forEach(finishHere);
  }

  #pump(): void {
    if (this.#busy) return;
    const p = this.#queue.shift();
    if (!p) return this.#after(this.#opts.idleMs, () => this.#stop());
    this.#busy = p;
    this.#after(this.#opts.timeoutMs, () => this.#lost(`no answer in ${this.#opts.timeoutMs} ms`));
    try {
      this.#worker ??= this.#spawn();
      this.#worker.postMessage({ id: p.id, job: p.job } satisfies BcryptRequest);
    } catch (e) {
      this.#lost(e instanceof Error ? e.message : String(e));
    }
  }

  #spawn(): Worker {
    this.spawned++;
    const w = new Worker(this.#opts.worker, { type: "module" });
    w.onmessage = (e: MessageEvent<BcryptResponse>) => {
      const p = this.#busy;
      if (p?.id !== e.data.id) return;
      this.#answered = true;
      this.#busy = null;
      if (e.data.ok) p.resolve(e.data.value);
      else p.reject(new Error(e.data.message));
      this.#pump();
    };
    w.onerror = (e) => {
      e.preventDefault();
      if (this.#worker === w) this.#lost(e.message || "crashed");
    };
    return w;
  }

  /**
   * The worker died or went silent. Its job finishes here, so a login never hangs or fails for it. A worker that never
   * answered at all (its module cannot load) is left alone for a while, or every login would wait for it again.
   */
  #lost(why: string): void {
    console.error("password worker lost:", why);
    const p = this.#busy;
    this.#busy = null;
    this.#stop();
    if (!this.#answered) {
      this.#retryAt = Date.now() + RETRY_MS;
      this.#queue.splice(0).forEach(finishHere);
    }
    if (p) finishHere(p);
    if (this.#queue.length) this.#pump();
  }

  #stop(): void {
    clearTimeout(this.#timer);
    this.#worker?.terminate();
    this.#worker = null;
  }

  /** Replaces the timer; unref'd, so neither an idle worker's stop nor a deadline keeps a process open. */
  #after(ms: number, fn: () => void): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(fn, ms);
    Deno.unrefTimer(this.#timer);
  }
}

function finishHere(p: Pending): void {
  runBcrypt(p.job).then(p.resolve, p.reject);
}

let shared: BcryptThread | undefined;
let users = 0;

/**
 * From here on this process's passwords go to the thread; the returned fn undoes it. Only `serve` calls it: a command
 * or a job has nobody waiting beside it, and a live worker would keep its process from ending.
 */
export function offloadPasswords(): () => void {
  users++;
  shared ??= new BcryptThread();
  return () => {
    if (--users) return;
    shared?.close();
    shared = undefined;
  };
}

/** A job on the thread when this process serves, here otherwise. */
export const bcryptJob = (job: BcryptJob): Promise<string | boolean> => shared ? shared.run(job) : runBcrypt(job);
