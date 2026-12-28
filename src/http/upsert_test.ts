import { assertEquals, assertRejects } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { LOCKED } from "../core/types.ts";
import { MemoryStorage } from "../files/storage.ts";
import { dbWith } from "../testing/mod.ts";

const seen: string[] = [];
/** What a guest may do to up_products, set by each test. */
let mayCreate = true;

const up_products = defineCollection({
  slug: "up_products",
  fields: [
    { name: "code", type: "text", required: true, unique: true },
    { name: "sku", type: "text" },
    { name: "price", type: "number", min: 0 },
    { name: "owner", type: "text" },
    { name: "partial", type: "text" },
    { name: "key", type: "text", unique: true, hidden: true },
    { name: "photo", type: "file" },
  ],
  indexes: [
    { fields: ["sku"], unique: true, where: "sku <> ''" },
    { fields: ["code", "price"], unique: true },
    { fields: ["owner"], unique: true },
    { fields: ["partial"], unique: true, where: "partial <> ''" },
  ],
  access: {
    read: () => true,
    create: () => mayCreate,
    update: () => ({ price: { less_than: 100 } }),
  },
  hooks: { afterChange: [({ operation, doc }) => void seen.push(`${operation} ${doc.code}`)] },
});
const up_locked = defineCollection({
  slug: "up_locked",
  fields: [{ name: "code", type: "text", unique: true }],
  access: { create: LOCKED, update: LOCKED },
});
registerCollections(up_products, up_locked);

async function setup() {
  mayCreate = true;
  const db = await dbWith([superusers, up_products, up_locked]);
  const storage = new MemoryStorage();
  const app = createApp({ db, mailer: new MemoryMailer(), storage });
  seen.length = 0;
  const put = async (query: string, body: unknown, c = "up_products") => {
    const form = body instanceof FormData;
    const r = await app.http.request(`/api/collections/${c}/records${query}`, {
      method: "PUT",
      headers: form ? {} : { "content-type": "application/json" },
      body: form ? body : JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };
  return { app, put, storage, products: app.store.collection(up_products) };
}

Deno.test("PUT ?by= creates the record the first time and updates it after, through rules and hooks", async () => {
  const t = await setup();
  const a = await t.put("?by=code", { code: "A1", price: 10 });
  assertEquals([a.status, a.json.price], [200, 10]);
  const b = await t.put("?by=code&fields=id,price", { code: "A1", price: 12 });
  assertEquals(b.json, { id: a.json.id, price: 12 });
  assertEquals(seen, ["create A1", "update A1"]);
  // Only what is sent changes, as in a PATCH.
  assertEquals((await t.put("?by=code", { code: "A1", "price+": 1 })).json.price, 13);
  assertEquals(await t.products.count(), 1);
  // By id, and by an index declared apart from the field.
  assertEquals((await t.put("?by=id", { id: a.json.id, owner: "ana" })).json.owner, "ana");
  assertEquals((await t.put("?by=owner", { owner: "ana", code: "A1", price: 20 })).json.id, a.json.id);
});

Deno.test("PUT ?by= refuses a field that does not identify one record, and a body without its value", async () => {
  const t = await setup();
  const errOf = async (query: string, body: unknown) => {
    const r = await t.put(query, body);
    assertEquals([r.status, r.json.message], [400, "Failed to upsert record."]);
    return Object.entries(r.json.data as Record<string, { code: string }>).map(([k, v]) => [k, v.code]).flat();
  };
  assertEquals(await errOf("", { code: "A1" }), ["by", "validation_required"]);
  // Not unique, unique only together with another or only for some rows, hidden, unknown.
  for (const by of ["price", "partial", "sku", "key", "nope"]) {
    assertEquals(await errOf(`?by=${by}`, { code: "A1", [by]: "x" }), ["by", "validation_invalid_value"]);
  }
  assertEquals(await errOf("?by=code", { price: 1 }), ["code", "validation_required"]);
  assertEquals(await errOf("?by=code", { code: ["A1"] }), ["code", "validation_invalid_value"]);
});

Deno.test("PUT ?by= answers a record out of the caller's reach exactly as a POST would", async () => {
  const t = await setup();
  await t.products.create({ code: "far", price: 500, owner: "bob" });
  const unique = { code: "validation_not_unique", message: "Value must be unique." };
  const r = await t.put("?by=code", { code: "far", price: 1 });
  assertEquals(r, { status: 400, json: { status: 400, message: "Failed to create record.", data: { code: unique } } });
  assertEquals((await t.put("?by=owner", { code: "new", owner: "bob" })).json.data, { owner: unique });
  // Without the right to create either, a taken code and a free one are the same answer.
  mayCreate = false;
  assertEquals(await t.put("?by=code", { code: "far" }), await t.put("?by=code", { code: "free" }));
  assertEquals((await t.put("?by=code", { code: "x" }, "up_locked")).status, 403);
  assertEquals((await t.products.find()).map((p) => p.price), [500]);
});

Deno.test("PUT ?by= takes files on either side and drops the one it replaces", async () => {
  const t = await setup();
  const form = (name: string) => {
    const f = new FormData();
    f.append("code", "A1");
    f.append("price", "1"); // the update rule reaches only records with a price
    f.append("photo", new File(["x"], name));
    return f;
  };
  await t.put("?by=code", form("one.txt"));
  const { json } = await t.put("?by=code", form("two.txt"));
  assertEquals([...t.storage.files.keys()].map((k) => k.split("/").pop()), [json.photo]);
});

Deno.test("store.upsert: two at once for the same key make one record", async () => {
  const t = await setup();
  const [a, b] = await Promise.all([
    t.products.upsert("code", { code: "A1", price: 1 }),
    t.products.upsert("code", { code: "A1", price: 2 }),
  ]);
  assertEquals([a.id === b.id, (await t.products.get(a.id)).price], [true, 2]);
  await assertRejects(() => t.products.upsert("code", { code: "A1", price: -1 }));
  // @ts-expect-error not a field of the collection
  void (() => t.products.upsert("nope", { code: "A1" }));
});
