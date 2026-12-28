import { assertEquals } from "@std/assert";
import { type AccessFn, type CollectionConfig, LOCKED, type Where } from "../core/types.ts";
import { makeReq } from "../engine/mod.ts";
import type { Store } from "../store/mod.ts";
import { insert, selectRow } from "../store/sqlite.ts";
import { dbWith } from "../testing/mod.ts";
import { findOne } from "../store/sqlite.ts";
import { registerCollections } from "../core/registry.ts";
import { ruledOut } from "./rule.ts";

const rr_alvos: CollectionConfig = { slug: "rr_alvos", fields: [{ name: "nome", type: "text" }] };
const rr_itens: CollectionConfig = {
  slug: "rr_itens",
  fields: [
    { name: "dono", type: "text" },
    { name: "vazio", type: "text" },
    { name: "n", type: "number" },
    { name: "ok", type: "checkbox" },
    { name: "tags", type: "select", options: ["a", "b"], hasMany: true },
    { name: "alvo", type: "relationship", relationTo: "rr_alvos" },
  ],
};
registerCollections(rr_alvos, rr_itens);

const guest = makeReq({} as Store);
const asks = (rule: AccessFn | typeof LOCKED | undefined, row?: Record<string, unknown>) =>
  ruledOut(guest, { ...rr_itens, access: { read: rule } }, row);

Deno.test("ruledOut never rejects a row the database would return, whatever the rule", async () => {
  const db = await dbWith([rr_alvos, rr_itens]);
  insert(db, rr_itens, "item1", { dono: "Ana", vazio: "", n: 5, ok: true, tags: ["a"], alvo: "" });
  insert(db, rr_itens, "item2", { dono: "5", n: null });
  insert(db, rr_itens, "item3", { dono: "a\0b", vazio: "\ud800", tags: [] });
  const values = [
    "Ana",
    "ana",
    "Ana ",
    "bia",
    "",
    "5",
    5,
    "5.0",
    true,
    false,
    null,
    undefined,
    "a",
    "b",
    "a\0b",
    "\ud800",
  ];
  const wheres: Where[] = [{}, { or: [] }, { and: [] }];
  for (const f of ["id", "dono", "vazio", "n", "ok", "tags", "alvo"]) {
    for (const v of values) {
      wheres.push({ [f]: { equals: v } }, { [f]: { not_equals: v } }, { [f]: { in: [v] } }, { [f]: { in: [v, "x"] } });
      wheres.push({ [f]: { equals: v, not_equals: "zz" } }, {
        and: [{ [f]: { equals: v } }, { id: { not_equals: "" } }],
      });
      wheres.push({ or: [{ [f]: { equals: v } }, { dono: { equals: "zz" } }] });
      wheres.push({ or: [{ dono: { equals: "zz" } }, { [f]: { like: String(v) } }] });
    }
    wheres.push({ [f]: { in: [] } }, { [f]: { exists: false } }, { [f]: { greater_than: "0" } });
  }
  let rejected = 0;
  for (const id of ["item1", "item2", "item3"]) {
    const row = selectRow(db, "rr_itens", id);
    for (const w of wheres) {
      if (!(await asks(() => w, row))) continue;
      rejected++;
      assertEquals(findOne(db, rr_itens, id, w), null, `${id} ${JSON.stringify(w)}`);
    }
  }
  assertEquals(rejected > 0, true);
});

Deno.test("ruledOut rejects by equals, in, and, or, without a query", async () => {
  const row = { id: "x", dono: "ana", alvo: null, tags: '["a"]' };
  const out = (w: Where) => asks(() => w, row);
  assertEquals(await out({ dono: { equals: "bia" } }), true);
  assertEquals(await out({ dono: { in: ["bia", "caio"] } }), true);
  assertEquals(await out({ alvo: { equals: "t1" } }), true);
  assertEquals(await out({ and: [{ id: { equals: "x" } }, { dono: { equals: "bia" } }] }), true);
  assertEquals(await out({ or: [{ dono: { equals: "bia" } }, { alvo: { equals: "t1" } }] }), true);
  assertEquals(await out({ or: [{ dono: { equals: "bia" } }, { "alvo.nome": { equals: "t" } }] }), false);
  assertEquals(await out({ dono: { equals: "ana" } }), false);
  assertEquals(await out({ tags: { equals: "a" } }), false);
});

Deno.test("ruledOut: false and LOCKED reject everyone, true no one; superusers, errors and no row go to the query", async () => {
  const row = { id: "x", dono: "ana" };
  assertEquals(await asks(() => false, row), true);
  assertEquals(await asks(LOCKED, row), true);
  assertEquals(await asks(undefined, row), true);
  assertEquals(await asks(() => true, row), false);
  assertEquals(await asks(() => ({ dono: { equals: "bia" } })), false);
  assertEquals(
    await asks(() => {
      throw new Error("boom");
    }, row),
    false,
  );
  assertEquals(await ruledOut({ ...guest, isSuperuser: true }, rr_itens, row), false);
});
