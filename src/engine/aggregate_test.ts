import { assertEquals, assertRejects } from "@std/assert";
import { type ApiError, type AuthUser, createApp, defineCollection, LOCKED, registerCollections } from "../../mod.ts";
import { dbWith } from "../testing/mod.ts";

const tag = defineCollection({
  slug: "ag_tag",
  fields: [{ name: "nome", type: "text" }],
  access: { read: () => true },
});
const order = defineCollection({
  slug: "ag_order",
  fields: [
    { name: "status", type: "select", options: ["paid", "open"] },
    { name: "total", type: "number" },
    { name: "due", type: "date" },
    { name: "gift", type: "checkbox" },
    { name: "tags", type: "relationship", relationTo: "ag_tag", hasMany: true },
    { name: "meta", type: "json" },
    { name: "sum", type: "number" },
    { name: "cost", type: "number", hidden: true },
    { name: "margin", type: "number", access: { read: () => false } },
    { name: "masked", type: "number", hooks: { afterRead: [() => 0] } },
    { name: "calc", type: "number", virtual: true },
  ],
  // Guests see no row over 1000.
  access: { read: ({ user }) => (user ? true : { total: { less_than_equal: 1000 } }) },
});
const vault = defineCollection({
  slug: "ag_vault",
  fields: [{ name: "n", type: "number" }],
  access: { read: LOCKED },
});
const shut = defineCollection({
  slug: "ag_shut",
  fields: [{ name: "n", type: "number" }],
  access: { read: () => false },
});
const member = defineCollection({
  slug: "ag_member",
  auth: true,
  fields: [{ name: "nome", type: "text" }],
  access: { read: () => true },
});
const all = [tag, order, vault, shut, member];
const root: AuthUser = { id: "su", collection: "_superusers", record: { id: "su" } };

async function setup() {
  registerCollections(...all);
  const app = createApp({ db: await dbWith(all), adminUiDir: false, mcp: { enabled: false } });
  const orders = app.store.collection(order);
  const x = (await app.store.collection(tag).create({ nome: "x" })).id;
  const y = (await app.store.collection(tag).create({ nome: "y" })).id;
  await orders.create({
    status: "paid",
    total: 10,
    due: "2026-01-02 00:00:00.000Z",
    gift: true,
    tags: [x, y],
    cost: 4,
  });
  await orders.create({ status: "paid", total: 20, tags: [x] });
  await orders.create({ status: "open", total: 5, due: "2026-03-01 00:00:00.000Z", tags: [y] });
  await orders.create({ total: 5000 });
  const get = async (query: string, slug = "ag_order") => {
    const r = await app.http.request(`/api/collections/${slug}/aggregate?${query}`);
    return { status: r.status, body: await r.json() };
  };
  return { app, orders, get };
}

Deno.test("aggregate: groups, sums and counts only the rows the list rule shows", async () => {
  const { app, orders, get } = await setup();
  assertEquals((await get("groupBy=status&sum=total&avg=total")).body, [
    { status: "open", count: 1, sum: { total: 5 }, avg: { total: 5 } },
    { status: "paid", count: 2, sum: { total: 30 }, avg: { total: 15 } },
  ]);
  assertEquals((await get("sum=total")).body, [{ count: 3, sum: { total: 35 } }]);
  assertEquals(await orders.aggregate({ sum: ["total", "cost"] }), [{ count: 4, sum: { total: 5035, cost: 4 } }]);
  assertEquals(await app.store.as(null).collection("ag_order").aggregate({}), [{ count: 3 }]);
  assertEquals((await get("sum=n", "ag_shut")).body, [{ count: 0, sum: { n: 0 } }]);
  const locked = await get("sum=n", "ag_vault");
  assertEquals([locked.status, locked.body.message], [403, "Only superusers can perform this action."]);
  assertEquals((await get("", "ag_nope")).status, 404);
});

Deno.test("aggregate: filter, sort, limit, min and max", async () => {
  const { get } = await setup();
  assertEquals((await get("groupBy=status&sort=-count")).body.map((r: { status: string }) => r.status), [
    "paid",
    "open",
  ]);
  assertEquals((await get("groupBy=status&sum=total&sort=-sum.total&limit=1")).body, [
    { status: "paid", count: 2, sum: { total: 30 } },
  ]);
  // An order with no date does not make "" the earliest.
  assertEquals((await get("min=due&max=due,total,gift")).body, [{
    count: 3,
    min: { due: "2026-01-02 00:00:00.000Z" },
    max: { due: "2026-03-01 00:00:00.000Z", total: 20, gift: true },
  }]);
  assertEquals((await get("groupBy=status&min=total&filter=total>100")).body, []);
  assertEquals((await get("min=due&avg=total&filter=total>100")).body, [
    { count: 0, avg: { total: null }, min: { due: null } },
  ]);
  assertEquals((await get("groupBy=gift")).body, [{ gift: false, count: 2 }, { gift: true, count: 1 }]);
});

Deno.test("aggregate: a filter through a list relation does not count a record twice", async () => {
  const { get } = await setup();
  const r = await get(`sum=total&filter=${encodeURIComponent("tags.nome ?= 'x' || tags.nome ?= 'y'")}`);
  assertEquals(r.body, [{ count: 3, sum: { total: 35 } }]);
});

Deno.test("aggregate: refuses what a list would hide, change or cannot be added up", async () => {
  const { app, get } = await setup();
  const refused = ["sum=cost", "groupBy=cost", "max=margin", "sum=masked", "sum=calc", "sum=nope", "sum=status"];
  refused.push(
    "groupBy=tags",
    "min=meta",
    "groupBy=sum",
    "sort=total",
    "groupBy=status&sort=sum.total",
    "sum=tags.nome",
  );
  for (const q of refused) assertEquals((await get(q)).status, 400, q);
  assertEquals((await get("groupBy=email", "ag_member")).status, 400);
  assertEquals((await get("filter=@request.auth.id=''")).status, 403);
  assertEquals((await get("filter=cost>1")).status, 400);
  assertEquals(await app.store.as(root).collection("ag_order").aggregate({ sum: ["cost"] }), [
    { count: 4, sum: { cost: 4 } },
  ]);
  for (const f of ["passwordHash", "tokenKey"]) {
    const e = await assertRejects(() => app.store.as(root).collection("ag_member").aggregate({ groupBy: [f] }));
    assertEquals((e as ApiError).status, 400);
  }
});

Deno.test("aggregate: more than 1000 groups is a 400, unless a limit asks for a part", async () => {
  const { app, get } = await setup();
  const ins = app.db.prepare("INSERT INTO ag_order (id, created, updated, total) VALUES (?, '', '', 1)");
  app.db.exec("BEGIN");
  for (let i = 0; i < 1001; i++) ins.run(`o${String(i).padStart(14, "0")}`);
  app.db.exec("COMMIT");
  assertEquals((await get("groupBy=id")).status, 400);
  assertEquals((await get("groupBy=id&limit=5")).body.length, 5);
  assertEquals((await get("groupBy=id&limit=5000")).body.length, 1000);
});
