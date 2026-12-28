import { assertEquals, assertRejects } from "@std/assert";
import { defineCollection } from "../core/define.ts";
import { ApiError, stableUnprocessable } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import type { Doc } from "../core/types.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";

const ns_orders = defineCollection({
  slug: "ns_orders",
  nestedCreate: { max: 5 },
  fields: [
    { name: "status", type: "text", required: true },
    { name: "total", type: "number" },
    // A field of its own wins over the back relation of the same name.
    { name: "ns_items_via_alt", type: "json" },
  ],
  access: { read: () => true, create: () => true },
});
const ns_items = defineCollection({
  slug: "ns_items",
  nestedCreate: true,
  fields: [
    { name: "order", type: "relationship", relationTo: "ns_orders", required: true },
    { name: "alt", type: "relationship", relationTo: "ns_orders" },
    { name: "qty", type: "number", min: 1, required: true },
    { name: "secret", type: "checkbox" },
  ],
  access: { read: () => ({ secret: { not_equals: true } }), create: ({ data }) => data?.qty !== 13 },
  hooks: {
    beforeChange: [({ data }) => {
      if (data.qty === 99) throw stableUnprocessable("out_of_stock", "Only 98 left.");
    }],
    afterChange: [async ({ req, doc }) => {
      const orders = req.store.collection("ns_orders");
      const order = await orders.get(String(doc.order));
      await orders.update(order.id, { total: Number(order.total) + Number(doc.qty) });
    }],
  },
});
const ns_notes = defineCollection({
  slug: "ns_notes",
  fields: [
    { name: "text", type: "text", required: true },
    { name: "item", type: "relationship", relationTo: "ns_items" },
    { name: "orders", type: "relationship", relationTo: "ns_orders", hasMany: true },
  ],
  access: { read: () => true, create: () => true },
});
const ns_invoice = defineCollection({
  slug: "ns_invoice",
  fields: [{ name: "order", type: "relationship", relationTo: "ns_orders", unique: true }],
  access: { read: () => true, create: () => true },
});
const ns_locked = defineCollection({
  slug: "ns_locked",
  fields: [{ name: "order", type: "relationship", relationTo: "ns_orders" }],
});
/** The same relation without the option. */
const ns_plain = defineCollection({
  slug: "ns_plain",
  fields: [{ name: "status", type: "text" }],
  access: { read: () => true, create: () => true },
});
const ns_parts = defineCollection({
  slug: "ns_parts",
  fields: [{ name: "plain", type: "relationship", relationTo: "ns_plain" }],
  access: { read: () => true, create: () => true },
});
const all = [ns_orders, ns_items, ns_notes, ns_invoice, ns_locked, ns_plain, ns_parts];
registerCollections(...all);

async function setup() {
  const store = createStore(await dbWith(all));
  const guest = store.as(null);
  return { store, guest, orders: guest.collection("ns_orders") };
}
const under = (d: Doc, key: string) => (d.expand as Record<string, Doc[]> | undefined)?.[key];

Deno.test("nested create writes the parent and its children in order and answers them under expand", async () => {
  const { store, orders } = await setup();
  const other = await orders.create({ status: "other" });
  const d = await orders.create({
    status: "new",
    // The client cannot hang a child on another parent.
    ns_items_via_order: [{ qty: 2, order: other.id }, { qty: 3 }, { qty: 4, secret: true }],
  });
  // The total the children's hooks wrote is the one answered; the child the caller may not read is left out.
  assertEquals([d.status, d.total], ["new", 9]);
  assertEquals(under(d, "ns_items_via_order")?.map((i) => [i.qty, i.order]), [[2, d.id], [3, d.id]]);
  assertEquals(await store.collection(ns_items).count({ where: { order: { equals: d.id } } }), 3);
});

Deno.test("nested create goes down more than one level, into list relations and unique ones", async () => {
  const { orders } = await setup();
  const d = await orders.create({
    status: "new",
    ns_items_via_order: [{ qty: 1, ns_notes_via_item: [{ text: "fragile" }] }],
    ns_notes_via_orders: [{ text: "leave at the door" }],
    ns_invoice_via_order: {},
  });
  const [item] = under(d, "ns_items_via_order")!;
  assertEquals(under(item, "ns_notes_via_item")?.map((n) => n.text), ["fragile"]);
  assertEquals(under(d, "ns_notes_via_orders")?.map((n) => n.orders), [[d.id]]);
  assertEquals((under(d, "ns_invoice_via_order") as unknown as Doc).order, d.id);
});

Deno.test("nested create: a child that fails undoes everything and says which one and why", async () => {
  const { store, orders } = await setup();
  const errOf = async (data: Record<string, unknown>) => {
    const e = await assertRejects(() => orders.create({ status: "new", ...data }), ApiError);
    assertEquals([e.status, e.message], [400, "Failed to create record."]);
    return e.data as unknown;
  };
  assertEquals(await errOf({ ns_items_via_order: [{ qty: 1 }, { qty: 0.5 }] }), {
    ns_items_via_order: { 1: { qty: { code: "validation_min_number_constraint", message: "Must be >= 1." } } },
  });
  // The child's own create rule.
  assertEquals(await errOf({ ns_items_via_order: [{ qty: 13 }] }), {
    ns_items_via_order: { 0: { code: "nested_create_failed", message: "Failed to create record." } },
  });
  assertEquals(await errOf({ ns_locked_via_order: [{}] }), {
    ns_locked_via_order: { 0: { code: "nested_create_failed", message: "Only superusers can perform this action." } },
  });
  // A stable domain code keeps its name.
  assertEquals(await errOf({ ns_items_via_order: [{ qty: 99 }] }), {
    ns_items_via_order: { 0: { code: "out_of_stock", message: "Only 98 left." } },
  });
  assertEquals(await errOf({ ns_items_via_order: [{ qty: 1, ns_notes_via_item: [{ text: "ok" }, {}] }] }), {
    ns_items_via_order: {
      0: { ns_notes_via_item: { 1: { text: { code: "validation_required", message: "Cannot be blank." } } } },
    },
  });
  assertEquals([await store.collection(ns_orders).count(), await store.collection(ns_items).count()], [0, 0]);
});

Deno.test("nested create refuses what is not a list of records, and more of them than max at any depth", async () => {
  const { orders } = await setup();
  const codeOf = async (value: unknown) => {
    const e = await assertRejects(() => orders.create({ status: "new", ns_items_via_order: value }), ApiError);
    return (e.data.ns_items_via_order as { code: string }).code;
  };
  assertEquals(await codeOf("x"), "validation_invalid_value");
  assertEquals(await codeOf({ qty: 1 }), "validation_invalid_value");
  assertEquals(await codeOf([{ qty: 1 }, 2]), "validation_invalid_value");
  assertEquals(await codeOf(Array(6).fill({ qty: 1 })), "validation_length_too_long");
  const notes = Array(5).fill({ text: "x" });
  assertEquals(await codeOf([{ qty: 1, ns_notes_via_item: notes }]), "validation_length_too_long");
});

Deno.test("without the option, or under a name that is no back relation, the key is ignored as in PocketBase", async () => {
  const { store, guest, orders } = await setup();
  const plain = await guest.collection("ns_plain").create({ status: "x", ns_parts_via_plain: [{}] });
  assertEquals([plain.expand, await store.collection(ns_parts).count()], [undefined, 0]);
  const d = await orders.create({ status: "new", ns_items_via_qty: [{ qty: 1 }], nope_via_order: [{}] });
  assertEquals([d.expand, await store.collection(ns_items).count()], [undefined, 0]);
  const own = await orders.create({ status: "new", ns_items_via_alt: [{ qty: 1 }] });
  assertEquals([own.ns_items_via_alt, await store.collection(ns_items).count()], [[{ qty: 1 }], 0]);
});

Deno.test("the typed store takes children on a collection that opted in", async () => {
  const { store } = await setup();
  const d = await store.collection(ns_orders).create({ status: "new", ns_items_via_order: [{ qty: 1 }] });
  assertEquals(await store.collection(ns_items).count({ where: { order: { equals: d.id } } }), 1);
  // @ts-expect-error ns_plain did not opt in
  void (() => store.collection(ns_plain).create({ status: "x", ns_parts_via_plain: [{}] }));
});
