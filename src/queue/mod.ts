/** The one queue (§10 of docs/queue-design.md): jobs, schedules, long services, the worker. */
export { Queue, queueOf, type QueueOptions } from "./queue.ts";
export * from "../services/mod.ts";
export { currentJob } from "./context.ts";
export { shield } from "./fetch_gate.ts";
export { DEFAULT_RETENTION, type ListQuery, type Retention } from "./table.ts";
export type {
  DefineOptions,
  EnqueueOptions,
  JobAttempt,
  JobCtx,
  JobErrorCode,
  JobHandler,
  JobRow,
  JobStatus,
  NodeInfo,
  QueueName,
  ScheduleDef,
  Ticket,
} from "./types.ts";

import type { Store } from "../store/mod.ts";
import { queueOf } from "./queue.ts";
import type { EnqueueOptions, Ticket } from "./types.ts";

/**
 * Enqueues on the queue of the app that owns `store` (hooks and access fns have req.store, not the app). Inside a
 * transaction on that store it is part of it.
 */
export function enqueue(
  store: Pick<Store, "db">,
  name: string,
  payload?: unknown,
  opts?: EnqueueOptions,
): Promise<Ticket> {
  return queueOf(store.db).enqueue(name, payload, opts);
}

/** `Queue.cancel` for whoever has the store. */
export function cancel(store: Pick<Store, "db">, ticket: Ticket | string): Promise<void> {
  return queueOf(store.db).cancel(ticket);
}

/** `Queue.cancelKey` for whoever has the store. */
export function cancelKey(store: Pick<Store, "db">, name: string, key: string): Promise<void> {
  return queueOf(store.db).cancelKey(name, key);
}
