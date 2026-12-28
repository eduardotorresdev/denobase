import { assert, assertEquals } from "@std/assert";
import type { DatabaseSync } from "node:sqlite";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import type { AuthUser, CollectionConfig } from "../core/types.ts";
import { find, makeReq } from "../engine/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { defineView, from } from "../view/mod.ts";
import { compilePb } from "./mod.ts";

// The count of a filter over a relation is written another way than the page's WHERE: both must see the same rows.

const open = { read: () => true };
const rc_teams = defineCollection({ slug: "rc_teams", fields: [{ name: "name", type: "text" }], access: open });
const rc_customers = defineCollection({
  slug: "rc_customers",
  fields: [
    { name: "team", type: "text" },
    { name: "score", type: "number" },
    { name: "active", type: "checkbox" },
    { name: "data", type: "json" },
    { name: "home", type: "relationship", relationTo: "rc_teams" },
  ],
  // A rule that is a Where: the rows whose customer it hides leave the list, whatever branch of the filter matched.
  access: { read: ({ user }) => user ? { active: { equals: true } } : true },
});
const rc_orders = defineCollection({
  slug: "rc_orders",
  fields: [
    { name: "status", type: "text" },
    { name: "customer", type: "relationship", relationTo: "rc_customers" },
    { name: "watchers", type: "relationship", relationTo: "rc_customers", hasMany: true },
  ],
  access: open,
});
const rc_items = defineCollection({
  slug: "rc_items",
  fields: [
    { name: "order", type: "relationship", relationTo: "rc_orders" },
    { name: "orders", type: "relationship", relationTo: "rc_orders", hasMany: true },
    { name: "product", type: "text" },
    { name: "qty", type: "number" },
  ],
  access: open,
});
const rc_slips = defineCollection({
  slug: "rc_slips",
  fields: [{ name: "order", type: "relationship", relationTo: "rc_orders", unique: true }, {
    name: "code",
    type: "text",
  }],
  access: open,
});
const rc_order_view = defineView({
  slug: "rc_order_view",
  query: from(rc_orders).select({ status: "status", customer: "customer" }),
  access: open,
});
const ALL: CollectionConfig[] = [rc_teams, rc_customers, rc_orders, rc_items, rc_slips, rc_order_view];
registerCollections(...ALL);

/** Repeatable pseudo-random numbers (mulberry32). */
function random(seed: number) {
  return (n: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}

function seed(db: DatabaseSync, rnd: (n: number) => number): void {
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const names = ["id", "created", "updated", ...Object.keys(row)].map((n) => `"${n}"`).join(", ");
    const values = [`${table}${id++}`, "2024-01-01 00:00:00.000Z", "2024", ...Object.values(row)];
    db.prepare(`INSERT INTO ${table} (${names}) VALUES (${values.map(() => "?").join(", ")})`).run(...values);
    return String(values[0]);
  };
  let id = 1;
  const some = <T>(xs: readonly T[]): T => xs[rnd(xs.length)];
  // NULL and '' both happen: rows written here and rows that came from PocketBase.
  const team = () => some(["t1", "t2", "T1", "5", "", null]);
  const teams = ["a", "b", null].map((name) => insert("rc_teams", { name }));
  const customers = Array.from({ length: 14 }, () =>
    insert("rc_customers", {
      team: team(),
      score: some([0, 1, 5, null]),
      active: some([0, 1, 1, null]),
      data: some([null, '{"a":"t1"}', '"t1"']),
      home: some([...teams, null]),
    }));
  const list = (xs: string[]) => some([null, "[]", JSON.stringify([some(xs)]), JSON.stringify([some(xs), some(xs)])]);
  const orders = Array.from(
    { length: 60 },
    () => insert("rc_orders", { status: team(), customer: some([...customers, null]), watchers: list(customers) }),
  );
  for (let i = 0; i < 110; i++) {
    insert("rc_items", {
      order: some([...orders, null]),
      orders: list(orders),
      product: team(),
      qty: some([0, 1, 5, null]),
    });
  }
  for (const o of orders.slice(0, 30)) insert("rc_slips", { order: o, code: team() });
}

const setup = async () => {
  const db = await dbWith(ALL);
  seed(db, random(7));
  return { db, store: createApp({ db, mailer: new MemoryMailer() }).store };
};

const PATHS = [
  "customer.team",
  "customer.score",
  "customer.active",
  "customer.id",
  "customer.created",
  "customer.data",
  "customer.data.a",
  "customer.home",
  "customer.home.name",
  "customer.team:lower",
  "watchers.team",
  "rc_items_via_order.product",
  "rc_items_via_order.qty",
  "rc_items_via_order.id",
  "rc_items_via_orders.product",
  "rc_slips_via_order.code",
  "rc_order_view_via_customer.status",
  "customer.rc_orders_via_customer.status",
  "status",
];
const VALUES = ["'t1'", "'t2'", "'5'", "5", "1", "0", "''", "null", "true", "false", "status", "'rc_customers5'"];
const OPS = ["=", "=", "=", "?=", "?=", "?=", "!=", "?!=", "~", ">", "?<="];

Deno.test("a count over a relation agrees with the rows the filter lists", async () => {
  const { store } = await setup();
  const rnd = random(42);
  const term = (): string => {
    // rc_order_view points at rc_customers, so only a path from there reaches it.
    const path = PATHS.filter((p) => !p.startsWith("rc_order_view"))[rnd(PATHS.length - 1)];
    const value = VALUES[rnd(VALUES.length)], op = OPS[rnd(OPS.length)];
    return op.length < 3 && op !== "~" && !op.includes(">") && !op.includes("<") && rnd(6) === 0
      ? `${value} ${op} ${path}`
      : `${path} ${op} ${value}`;
  };
  const tree = (depth: number): string => {
    if (depth === 0 || rnd(3) === 0) return term();
    return `(${tree(depth - 1)} ${rnd(2) ? "&&" : "||"} ${tree(depth - 1)})`;
  };
  const users: (AuthUser | null)[] = [
    { id: "su", collection: "_superusers", record: { id: "su" } },
    { id: "u", collection: "rc_users", record: { id: "u" } },
    null,
  ];
  let matched = 0;
  for (let i = 0; i < 900; i++) {
    const filter = i < 300 ? term() : tree(1 + rnd(3));
    const collection = i % 9 === 0 && !filter.includes("_via_") && !filter.includes("watchers")
      ? "rc_order_view"
      : "rc_orders";
    const sort = [undefined, "-status", "customer.team", "rc_items_via_order.qty"][
      collection === "rc_orders" ? rnd(4) : 0
    ];
    const args = { collection, req: makeReq(store, users[i % 3]), filter, sort };
    // Every match fits in one page, whose length is then the total; page 2 of one row always asks for the count.
    const page = await find({ ...args, perPage: 1000 });
    const counted = await find({ ...args, page: 2, perPage: 1 });
    assertEquals(counted.totalItems, page.items.length, `${collection}: ${filter} (sort ${sort}, user ${i % 3})`);
    if (page.items.length) matched++;
  }
  assert(matched > 200, `only ${matched} filters matched something`);
});

const compiled = (c: CollectionConfig, filter: string) =>
  compilePb(c, { filter }, { collections: ALL, allowHidden: true });

Deno.test("a count reads the bare relation column; the page keeps PB's expression", () => {
  const one = compiled(rc_orders, "customer.team = 't1'");
  assertEquals(
    one.where,
    `(CASE WHEN "rc_orders_customer"."id" IS NULL THEN NULL ELSE COALESCE("rc_orders_customer"."team", '') END) = ?`,
  );
  assertEquals([one.count, one.params], [{ where: `"rc_orders_customer"."team" = ?` }, ["t1"]]);
  const back = compiled(rc_orders, "rc_items_via_order.product ?= 't1'");
  assertEquals(back.count, {
    where: `"rc_orders_rc_items_via_order"."product" = ?`,
    alone: `"rc_orders"."id" IN (SELECT "rc_items"."order" FROM "rc_items" WHERE "rc_items"."product" = ?)`,
  });
  // With another condition the join stays: SQLite chooses which side narrows more.
  assertEquals(compiled(rc_orders, "status = 'x' && rc_items_via_order.product ?= 't1'").count?.alone, undefined);
});

Deno.test("what NULL, lists, views, modifiers or another operator could tell apart keeps one form", () => {
  for (
    const filter of [
      "customer.team = ''",
      "customer.team = null",
      "customer.score = 0",
      "customer.active = false",
      // A number against a text column: the bare column's affinity would convert it.
      "customer.team = 5",
      "customer.score = '5'",
      "customer.team != 't1'",
      "customer.team > 't1'",
      "customer.team:lower = 't1'",
      "customer.data = 't1'",
      "customer.home.name = 'a'",
      "watchers.team ?= 't1'",
      "rc_items_via_orders.product ?= 't1'",
      "customer.team = status",
    ]
  ) assertEquals(compiled(rc_orders, filter).count, undefined, filter);
  assertEquals(compiled(rc_order_view, "customer.team = 't1'").count, undefined);
  assertEquals(compiled(rc_customers, "rc_order_view_via_customer.status ?= 't1'").count, undefined);
});
