import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { exportCollection } from "../collections/export.ts";
import { openDb } from "../core/db.ts";
import { defineCollection, defineSingleton, SINGLETON_ID } from "../core/define.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import type { CollectionConfig } from "../core/types.ts";
import { configToSnapshot, diff } from "../migrations/mod.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";
import { createStore } from "./mod.ts";
import { sg_race } from "./testdata/singleton.ts";

Deno.env.set("BCRYPT_COST", "4");

const created: string[] = [];
const sg_settings = defineSingleton({
  slug: "sg_settings",
  fields: [
    { name: "name", type: "text", required: true, defaultValue: "My store" },
    { name: "deliveryFee", type: "number", defaultValue: 0 },
    { name: "color", type: "select", options: ["red", "blue"] },
  ],
  access: { read: () => true, create: () => true, update: ({ user }) => !!user, delete: () => true },
  hooks: { afterChange: [({ operation, doc }) => void created.push(`${operation}:${doc.id}`)] },
});
const sg_locked = defineSingleton({ slug: "sg_locked", fields: [{ name: "x", type: "text" }] });
const sg_many = defineCollection({ slug: "sg_many", fields: [{ name: "x", type: "text" }] });
registerCollections(sg_settings, sg_locked, sg_many);
const all = [superusers, sg_settings, sg_locked, sg_many] as CollectionConfig[];

async function setup() {
  created.length = 0;
  const db = await dbWith(all);
  const app = createApp({ db, mailer: new MemoryMailer(), adminUiDir: false });
  const admin = await app.store.collection("_superusers").create({
    email: "a@a.co",
    password: "12345678",
    passwordConfirm: "12345678",
  });
  const token = await tokenFor(db, "_superusers", admin);
  const call = async (method: string, path: string, body?: unknown, as?: string) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (as) headers.Authorization = as;
    const res = await app.http.request(`/api/collections/${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  const rows = (slug: string) => Number((db.prepare(`SELECT COUNT(*) AS n FROM "${slug}"`).get() as { n: number }).n);
  return { db, app, token, call, rows };
}

Deno.test("the record is there from the first use, with the defaults, typed, once", async () => {
  const { app, rows } = await setup();
  const s = app.store.singleton(sg_settings);
  assertEquals(rows("sg_settings"), 0);
  const got = await Promise.all(Array.from({ length: 20 }, () => s.get()));
  assertEquals(new Set(got.map((r) => r.id)), new Set([SINGLETON_ID]));
  assertEquals([rows("sg_settings"), created], [1, [`create:${SINGLETON_ID}`]]);
  const fee: number = got[0].deliveryFee;
  const color: "red" | "blue" = got[0].color;
  assertEquals([got[0].name, fee, color], ["My store", 0, ""]);
  const after = await s.update({ deliveryFee: 5 });
  assertEquals([after.name, after.deliveryFee], ["My store", 5]);
  // @ts-expect-error unknown field
  void (() => s.update({ nope: 1 }));
  // By slug the record is an untyped Doc; the collection store sees the same one.
  assertEquals((await app.store.singleton("sg_settings").get()).deliveryFee, 5);
  assertEquals(await app.store.collection(sg_settings).count(), 1);
  assertThrows(() => app.store.singleton("sg_many"), Error, "not a singleton");
  await app.terminate();
});

Deno.test("an update may be the first use, and a transaction that rolls back takes the record with it", async () => {
  const { app, rows, db } = await setup();
  await assertRejects(() => app.store.singleton(sg_settings).update({ color: "green" as "red" }), ApiError);
  assertEquals(rows("sg_settings"), 0);
  assertEquals((await app.store.singleton(sg_settings).update({ color: "red" })).color, "red");
  db.exec("DELETE FROM sg_settings");
  await app.store.collection(sg_settings).updateMany([{ id: SINGLETON_ID, data: { deliveryFee: 3 } }]);
  assertEquals((await app.store.singleton(sg_settings).get()).deliveryFee, 3);
  await app.terminate();
});

Deno.test("a second record and the delete are a 400 for the store, a superuser and anyone else", async () => {
  const { app, call, token, rows } = await setup();
  const records = app.store.collection(sg_settings);
  // The first create may be explicit, but only under the fixed id.
  const other = await assertRejects(() => records.create({ id: "abcdefghij12345", name: "x" } as never), ApiError);
  assertEquals([other.status, other.data.id.code, rows("sg_settings")], [400, "validation_pk_invalid", 0]);
  assertEquals((await records.create({ name: "mine" })).id, SINGLETON_ID);
  for (const data of [{ name: "x" }, { id: SINGLETON_ID, name: "x" }, { id: "abcdefghij12345", name: "x" }]) {
    assertEquals((await assertRejects(() => records.create(data), ApiError)).status, 400);
    for (const as of [undefined, token]) {
      const r = await call("POST", "sg_settings/records", data, as);
      assertEquals([r.status, r.body.message, r.body.data.id.code], [
        400,
        "Failed to create record.",
        "validation_pk_invalid",
      ]);
    }
  }
  assertEquals((await assertRejects(() => records.delete(SINGLETON_ID), ApiError)).status, 400);
  for (const as of [undefined, token]) {
    assertEquals((await call("DELETE", `sg_settings/records/${SINGLETON_ID}`, undefined, as)).status, 400);
  }
  assertEquals([rows("sg_settings"), (await app.store.singleton(sg_settings).get()).name], [1, "mine"]);
  await app.terminate();
});

Deno.test("the record routes work from the first request, under the collection's rules", async () => {
  const { app, call, token, rows } = await setup();
  const url = `sg_settings/records/${SINGLETON_ID}`;
  const seen = await call("GET", url);
  assertEquals([seen.status, seen.body.name], [200, "My store"]);
  const list = await call("GET", "sg_settings/records");
  assertEquals([list.body.totalItems, list.body.items[0].id], [1, SINGLETON_ID]);
  assertEquals((await call("PATCH", url, { name: "x" })).status, 404);
  assertEquals((await call("PATCH", url, { name: "x" }, token)).body.name, "x");
  assertEquals((await call("GET", "sg_settings/records/abcdefghij12345")).status, 404);
  // A guest who may not read it does not make it either.
  assertEquals((await call("GET", `sg_locked/records/${SINGLETON_ID}`)).status, 403);
  assertEquals((await call("GET", "sg_locked/records")).status, 403);
  const guest = await assertRejects(() => app.store.as(null).singleton(sg_locked).get(), ApiError);
  assertEquals([guest.status, rows("sg_locked")], [403, 0]);
  assertEquals((await call("GET", "sg_locked/records", undefined, token)).body.totalItems, 1);
  assertEquals((await app.store.as(null).singleton(sg_settings).get()).name, "x");
  await app.terminate();
});

Deno.test("defineSingleton refuses what one record made of defaults cannot be", () => {
  const bad = (c: unknown, why: string) => {
    assertThrows(() => defineSingleton(c as never), Error, why);
    assertThrows(() => registerCollections({ ...(c as CollectionConfig), singleton: true }), Error, why);
  };
  bad({ slug: "sg_bad", fields: [{ name: "a", type: "text", required: true }] }, `"a" needs a defaultValue`);
  bad({ slug: "sg_bad", fields: [], auth: true }, "auth");
  bad({ slug: "sg_bad", fields: [], expire: { field: "updated", after: "1d" } }, "expire");
  bad({ slug: "sg_bad", fields: [], id: { min: 1, max: 9, pattern: /a/ } }, `"id"`);
  defineSingleton({
    slug: "sg_ok",
    fields: [{ name: "a", type: "text", required: true, hooks: { beforeValidate: [({ value }) => value || "a"] } }],
  });
});

Deno.test("a collection turned into a singleton needs no migration; its old records may go", async () => {
  const plain: CollectionConfig = { slug: "sg_locked", fields: sg_locked.fields };
  assertEquals(diff(configToSnapshot([plain]), configToSnapshot([sg_locked])), []);
  assertEquals(exportCollection(sg_locked, []).singleton, SINGLETON_ID);
  assertEquals("singleton" in exportCollection(plain, []), false);
  const store = createStore(await dbWith(all));
  store.db.exec(`INSERT INTO sg_locked (id, created, updated, x) VALUES ('oldoldoldold001', '', '', 'old')`);
  assertEquals((await store.singleton(sg_locked).get()).id, SINGLETON_ID);
  await store.collection(sg_locked).delete("oldoldoldold001");
  assertEquals((await store.collection(sg_locked).find()).map((r) => r.id), [SINGLETON_ID]);
});

Deno.test("threads using it for the first time together end with one record", async () => {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/data.db`;
  (await dbWith([sg_race], openDb(path))).close();
  const workers = Array.from(
    { length: 4 },
    () => new Worker(new URL("./testdata/singleton_worker.ts", import.meta.url), { type: "module" }),
  );
  const next = (w: Worker) => new Promise((done) => w.onmessage = (m) => done(m.data));
  try {
    await Promise.all(workers.map(next));
    const answers = Promise.all(workers.map(next));
    for (const w of workers) w.postMessage(path);
    const seen = (await answers).flat() as [string, string, number][];
    assertEquals(seen.length, 20, JSON.stringify(seen));
    assertEquals(new Set(seen.map(String)).size, 1);
    assertEquals([seen[0][0], seen[0][2]], [SINGLETON_ID, 7]);
  } finally {
    for (const w of workers) w.terminate();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the writes by filter and an upsert keep a singleton one record", async () => {
  const t = await setup();
  const settings = t.app.store.collection(sg_settings);
  // Created on the way: nothing had read it yet.
  assertEquals(await settings.updateWhere({ deliveryFee: { equals: 0 } }, { deliveryFee: 5 }), {
    updated: 1,
    hasMore: false,
  });
  const e = await assertRejects(() => settings.deleteWhere({ deliveryFee: { equals: 5 } }), ApiError);
  assertEquals(e.status, 400);
  await settings.upsert("id", { id: SINGLETON_ID, color: "red" } as never);
  assertEquals([t.rows("sg_settings"), (await t.app.store.singleton(sg_settings).get()).color], [1, "red"]);
});
