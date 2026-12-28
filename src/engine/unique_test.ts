import { assertEquals, assertRejects, assertThrows } from "@std/assert";
import { defineCollection } from "../core/define.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { uniqueAsPb } from "./unique.ts";

const un_items = defineCollection({
  slug: "un_items",
  fields: [{ name: "a", type: "text" }, { name: "b", type: "text" }, { name: "c", type: "text" }],
  indexes: [{ fields: ["a", "b"], unique: true }],
});
const un_users = defineCollection({ slug: "un_users", auth: true, fields: [] });
registerCollections(un_items, un_users);

const taken = { code: "validation_not_unique", message: "Value must be unique." };

Deno.test("creates racing for one id: one wins, the others get PB's 400 instead of a 500", async () => {
  const items = createStore(await dbWith([un_items])).collection("un_items");
  const out = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) => items.create({ id: "abcdefghij12345", a: `${i}` })),
  );
  assertEquals(out.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of out) {
    if (r.status === "fulfilled") continue;
    const e = r.reason as ApiError;
    assertEquals([e.status, e.message, e.data], [400, "Failed to create record.", { id: taken }]);
  }
  assertEquals(await items.count(), 1);
});

Deno.test("a unique index over several fields names each of them, on create and on update", async () => {
  const items = createStore(await dbWith([un_items])).collection("un_items");
  await items.create({ a: "1", b: "1" });
  const other = await items.create({ a: "1", b: "2" });
  const create = await assertRejects(() => items.create({ a: "1", b: "1" }), ApiError);
  assertEquals([create.status, create.message, create.data], [400, "Failed to create record.", { a: taken, b: taken }]);
  const update = await assertRejects(() => items.update(other.id, { b: "1" }), ApiError);
  assertEquals([update.status, update.message, update.data], [400, "Failed to update record.", { a: taken, b: taken }]);
  assertEquals(await items.count(), 2);
});

Deno.test("the email index of an auth collection, told by SQLite by its name, still names the field", async () => {
  const db = await dbWith([un_users]);
  const insert = (id: string) =>
    db.prepare(
      `INSERT INTO un_users (id, email, passwordHash, tokenKey, created, updated) VALUES (?, 'a@x.io', '', ?, '', '')`,
    )
      .run(id, id);
  insert("a");
  const e = assertThrows(() => uniqueAsPb(un_users, "create", () => insert("b")), ApiError);
  assertEquals([e.status, e.data], [400, { email: taken }]);
});
