/** The fetch gate: inside a job, a canceled one sends nothing more and what it is sending is interrupted. */
import { AsyncLocalStorage } from "node:async_hooks";
import { assertNotCanceled, liveJob } from "./context.ts";

/** The platform's fetch, for the queue's own traffic. */
export const rawFetch = globalThis.fetch;
const shielded = new AsyncLocalStorage<true>();
let installed = false;

/** Installed before the setup loads: a client that keeps `fetch` at import time keeps this one. */
export function installFetchGate(): void {
  if (installed) return;
  installed = true;
  const under = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const job = liveJob();
    if (!job || shielded.getStore()) return await under(input, init);
    assertNotCanceled(job);
    const own = init?.signal ?? (input instanceof Request ? input.signal : null);
    const signal = own ? AbortSignal.any([own, job.stop.signal]) : job.stop.signal;
    return await under(input, { ...init, signal });
  };
}

/** An outside effect that must not be cut halfway: checked before it starts, then left to finish. */
export async function shield<T>(fn: () => Promise<T>): Promise<T> {
  const job = liveJob();
  if (job) assertNotCanceled(job);
  return await shielded.run(true, fn);
}
