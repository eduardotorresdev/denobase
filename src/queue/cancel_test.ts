/** Key, ticket and cancel on app.queue, on a db in memory. */
import { assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb, tx } from "../core/db.ts";
import { cancel, cancelKey, enqueue } from "./mod.ts";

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
