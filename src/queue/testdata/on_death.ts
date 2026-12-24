import { defineSetup } from "../../app.ts";

/** One job per way of ending (on_death_test.ts); t_obituary is the onDeath of them all. */
export default defineSetup((app) => {
  app.db.exec(`CREATE TABLE IF NOT EXISTS t_told (deadJob TEXT, geracao TEXT)`);
  app.queue.define<{ deadJob: string; geracao: string }>("t_obituary", (ctx) => {
    app.db.prepare(`INSERT INTO t_told VALUES (?, ?)`).run(ctx.payload.deadJob, ctx.payload.geracao);
  });
  const last = { queue: "heavy", maxAttempts: 1, onDeath: "t_obituary" } as const;
  const die = () => Deno.kill(Deno.pid, "SIGKILL");
  const wait = (signal: AbortSignal, ms: number) =>
    new Promise<void>((done, stop) => {
      setTimeout(done, ms);
      signal.addEventListener("abort", () => stop(signal.reason));
    });

  app.queue.define("t_dies", die, last);
  app.queue.define("t_stuck", () => {
    const end = Date.now() + 60_000;
    while (Date.now() < end) { /* never looks at the signal */ }
  }, { ...last, timeoutMs: 500 });
  // Blocked, so it never reads the cancel: its time runs out (t_deaf_timeout) or its node vanishes (t_deaf_lease).
  const deaf = () => {
    const end = Date.now() + 60_000;
    while (Date.now() < end) { /* never looks at the signal */ }
  };
  app.queue.define("t_deaf_timeout", deaf, { ...last, timeoutMs: 1_500 });
  app.queue.define("t_deaf_lease", deaf, { ...last, leaseMs: 1_500 });
  app.queue.define("t_obeys", (ctx) => wait(ctx.signal, 60_000), { ...last, timeoutMs: 500 });
  app.queue.define("t_hangs", (ctx) => wait(ctx.signal, 60_000), { ...last, leaseMs: 1_500 });

  app.queue.define("t_throws", () => {
    throw new Error("the handler says so itself");
  }, last);
  app.queue.define("t_fine", () => {}, last);
  app.queue.define("t_waits", (ctx) => wait(ctx.signal, 60_000), { ...last, queue: "normal", leaseMs: 3_000 });
  app.queue.define("t_dies_once", (ctx) => {
    if (ctx.attempt === 1) die();
  }, { ...last, maxAttempts: 2, backoffMs: 50 });
});
