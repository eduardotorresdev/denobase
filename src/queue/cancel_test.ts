/** Key, ticket and cancel on app.queue, on a db in memory. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb, tx } from "../core/db.ts";
import { service } from "../services/mod.ts";
import { cancel, cancelKey, enqueue, shield } from "./mod.ts";
import { runJob } from "./run.ts";
import { claimById } from "./table.ts";

function env() {
  const app = createApp({ db: openDb(":memory:"), adminUiDir: false });
  const ran: number[] = [];
  app.queue.define<{ m: string; n: number }>("idle", (ctx) => void ran.push(ctx.payload.n), {
    key: (p) => p.m,
    onConflict: "replace",
  });
  const rows = () => app.queue.list({ name: "idle" }).items;
  const later = { delayMs: 3_600_000 };
  return { app, ran, rows, later };
}

Deno.test("replace: the last one stays, and a rollback keeps the one before", async () => {
  const { app, rows, later } = env();
  for (const n of [1, 2, 3]) await enqueue(app.store, "idle", { m: "a", n }, later);
  assertEquals(rows().map((r) => [r.dedupe, (r.payload as { n: number }).n]), [["idle:a", 3]]);
  await tx(app.db, async () => {
    await enqueue(app.store, "idle", { m: "a", n: 4 }, later);
    throw new Error("undo");
  }).catch(() => {});
  assertEquals(rows().map((r) => (r.payload as { n: number }).n), [3]);
});

Deno.test("cancel by ticket and by key; twice, ended or unknown do nothing", async () => {
  const { app, rows, later, ran } = env();
  const t = await enqueue(app.store, "idle", { m: "a", n: 1 }, later);
  await cancel(app.store, t);
  await cancel(app.store, t);
  await enqueue(app.store, "idle", { m: "b", n: 2 }, later);
  await cancelKey(app.store, "idle", "b");
  await cancelKey(app.store, "idle", "nobody");
  assertEquals(rows(), []);
  const done = await enqueue(app.store, "idle", { m: "c", n: 3 });
  await app.queue.drain();
  await cancel(app.store, done);
  assertEquals([ran, rows()[0].status], [[3], "done"]);
});

const echo = service<{ say(): Promise<string> }>("t_cancel_echo");

/** Runs `fn` as a job to its end and gives back its row. */
async function job(fn: Parameters<ReturnType<typeof env>["app"]["queue"]["define"]>[1]) {
  const { app } = env();
  echo.provide(app, { say: () => Promise.resolve("said") });
  app.queue.define("j", fn, { maxAttempts: 3 });
  const t = await app.queue.enqueue("j");
  await app.queue.drain();
  return app.queue.get(t.id)!;
}

/** The flag as another process would write it. */
const flag = (db: ReturnType<typeof openDb>, id: string) =>
  db.prepare(`UPDATE _jobs SET cancel = 1 WHERE id = ?`).run(id);

function server() {
  const s = Deno.serve({ port: 0, onListen: () => {} }, () => new Response("ok"));
  return { url: `http://localhost:${s.addr.port}/`, close: () => s.shutdown() };
}

Deno.test("canceled, each gate refuses even a job that swallows the refusal, and it ends canceled", async () => {
  const { url, close } = server();
  const passed: string[] = [];
  const row = await job(async (ctx) => {
    flag(ctx.app.db, ctx.job.id);
    const doors = {
      db: () => tx(ctx.app.db, () => {}),
      service: () => echo.say(),
      realtime: () => ctx.app.realtime.publish("t", {}),
      fetch: () => fetch(url),
      shield: () => shield(() => Promise.resolve()),
    };
    for (const [name, door] of Object.entries(doors)) {
      await Promise.resolve().then<unknown>(door).then(() => passed.push(name), () => {});
    }
  });
  assertEquals([passed, row.status, row.errorCode], [[], "canceled", "canceled_running"]);
  await close();
});

Deno.test("shield lets a started effect finish; a timed out job and a timer left behind still fetch", async () => {
  const { url, close } = server();
  const got: string[] = [];
  const read = async (what: string) => got.push(`${what}:${await (await fetch(url)).text()}`);
  await job(async (ctx) => {
    await shield(async () => {
      flag(ctx.app.db, ctx.job.id);
      await read("shielded");
    });
  });
  let later!: Promise<unknown>;
  await job((ctx) => {
    later = new Promise((r) => setTimeout(r, 20)).then(() => {
      flag(ctx.app.db, ctx.job.id);
      return read("timer");
    });
  });
  await later;
  // Inline runs have no timeout of their own: the abort a supervisor would send.
  const { app } = env();
  app.queue.define("late", async (ctx) => {
    await new Promise((r) => ctx.signal.addEventListener("abort", r));
    await read("timeout");
  });
  const t = await app.queue.enqueue("late", null, { delayMs: 3_600_000 });
  const row = await tx(app.db, () => claimById(app.db, t.id, "test", Date.now()));
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error("timeout")), 20);
  await runJob({ app, db: app.db, ac, thread: "inline" }, row!);
  assertEquals(got, ["shielded:ok", "timer:ok", "timeout:ok"]);
  await close();
});

Deno.test("ctx.cancel ends the job canceled with no retry; ctx.delay refuses after a cancel", async () => {
  const gave = await job((ctx) => ctx.cancel("nothing to do"));
  assertEquals([gave.status, gave.attempts, gave.history.length], ["canceled", 1, 1]);
  assert(gave.error.includes("nothing to do"));
  let waited = false;
  const slept = await job(async (ctx) => {
    flag(ctx.app.db, ctx.job.id);
    await ctx.delay(3_600_000);
    waited = true;
  });
  assertEquals([waited, slept.status], [false, "canceled"]);
});

Deno.test("an onDeath that names no job fails the boot", () => {
  const { app } = env();
  app.queue.define("a", () => {}, { onDeath: "obituray" });
  assertThrows(() => app.queue.checkDefinitions(), Error, 'onDeath "obituray"');
});
