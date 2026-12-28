import { Worker } from "node:worker_threads";

export type Thread = Worker;

/**
 * A thread running module (its messages come through node:worker_threads' parentPort). A node Worker, not a web one,
 * because it can be unref'd: an idle thread kept warm must not hold the process open.
 */
export function spawnThread(module: URL): Thread {
  if (module.protocol === "file:") return new Worker(module);
  // node:worker_threads refuses remote modules (the package loaded from JSR): a data: module imports it instead.
  const boot = `await import(${JSON.stringify(module.href)});`;
  return new Worker(new URL(`data:text/javascript,${encodeURIComponent(boot)}`));
}
