import { assert, assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import { stamp } from "../core/time.ts";
import { superusers } from "../core/superusers.ts";
import { validateSettings } from "../settings/validate.ts";
import { defaultSettings } from "../settings/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { notificationCollections } from "./collections.ts";

const cs = [superusers, ...notificationCollections];

async function setup(maxDays?: number) {
  const db = await dbWith(cs);
  const app = createApp({
    db,
    collections: cs,
    adminUiDir: false,
    settings: maxDays === undefined ? undefined : { notifications: { maxDays } },
  });
  const add = db.prepare(
    `INSERT INTO _notifications (id, created, updated, provider, channel, "to", status, idem)
     VALUES (?, ?, '', 'p', 'email', 'a@x.io', ?, '')`,
  );
  const days = (n: number) => stamp(new Date(Date.now() - n * 86_400_000));
  for (let i = 0; i < 1200; i++) add.run(`old${i}`, days(100), "sent");
  add.run("old-failed", days(100), "failed");
  add.run("old-queued", days(100), "queued");
  add.run("recent", days(5), "sent");
  const clean = async () => {
    await app.queue.runNow("__denobaseCleanup__");
    await app.queue.drain();
    return (db.prepare(`SELECT id FROM _notifications WHERE id NOT GLOB 'old[0-9]*' ORDER BY id`).all() as {
      id: string;
    }[]).map((r) => r.id);
  };
  const count = () => (db.prepare(`SELECT COUNT(*) n FROM _notifications`).get() as { n: number }).n;
  return { app, db, clean, count };
}

Deno.test("send log: kept forever by default", async () => {
  const t = await setup();
  assertEquals(await t.clean(), ["old-failed", "old-queued", "recent"]);
  assertEquals(t.count(), 1203);
  await t.app.terminate();
});

Deno.test("send log: maxDays drops old rows across batches, never a queued one", async () => {
  const t = await setup(90);
  assertEquals(await t.clean(), ["old-queued", "recent"]);
  assertEquals(t.count(), 2);
  await t.app.terminate();
});

Deno.test("send log: the cleanup passes where the notifications collections were never registered", async () => {
  const app = createApp({ db: openDb(), adminUiDir: false, settings: { notifications: { maxDays: 1 } } });
  await app.queue.runNow("__denobaseCleanup__");
  await app.queue.drain();
  const job = app.db.prepare(`SELECT status FROM _jobs WHERE name = '__denobaseCleanup__'`).get();
  assertEquals((job as { status: string }).status, "done");
  await app.terminate();
});

Deno.test("send log: the admin's list and the cleanup read the index by date", async () => {
  const t = await setup();
  const plan = (sql: string) =>
    (t.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join("\n");
  const list = plan(`SELECT * FROM _notifications ORDER BY created DESC LIMIT 30`);
  assert(list.includes("idx__notifications_created") && !list.includes("TEMP B-TREE"), list);
  const old = plan(`SELECT rowid FROM _notifications WHERE created <= '2020' AND status <> 'queued' LIMIT 500`);
  assert(old.includes("idx__notifications_created"), old);
  await t.app.terminate();
});

Deno.test("settings: notifications.maxDays must not be negative", () => {
  const s = defaultSettings();
  assertEquals(validateSettings(s), {});
  s.notifications.maxDays = -1;
  assertEquals(Object.keys(validateSettings(s)), ["notifications"]);
});
