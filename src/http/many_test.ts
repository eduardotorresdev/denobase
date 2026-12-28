import { assertEquals, assertRejects } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { LOCKED, type Where } from "../core/types.ts";
import { ApiError } from "../core/errors.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");

const seen: string[] = [];

const mn_users = defineCollection({ slug: "mn_users", auth: true, fields: [], access: { read: () => true } });
const mn_tasks = defineCollection({
  slug: "mn_tasks",
  fields: [
    { name: "status", type: "text" },
    { name: "n", type: "number", min: 0 },
    { name: "owner", type: "text" },
    { name: "tags", type: "json" },
    { name: "note", type: "text", hidden: true },
    { name: "doc", type: "file" },
    { name: "parent", type: "relationship", relationTo: "mn_tasks", cascadeDelete: true },
  ],
  access: {
    // Private ones are not even listed; the rest anyone may read, and only the owner may write.
    read: () => ({ owner: { not_equals: "private" } }),
    update: ({ user }) => (user ? { owner: { equals: user.id } } : false),
    delete: ({ user }) => (user ? { owner: { equals: user.id } } : LOCKED),
  },
  hooks: {
    afterChange: [({ operation, doc }) => void seen.push(`${operation} ${doc.n}`)],
    afterDelete: [({ doc }) => void seen.push(`delete ${doc.n}`)],
  },
});
const mn_closed = defineCollection({
  slug: "mn_closed",
  fields: [{ name: "n", type: "number" }],
  access: { read: () => true },
});
registerCollections(mn_users, mn_tasks, mn_closed);

async function setup() {
  const db = await dbWith([superusers, mn_users, mn_tasks, mn_closed]);
  const app = createApp({ db, mailer: new MemoryMailer() });
  const password = { password: "12345678", passwordConfirm: "12345678" };
  const ana = await app.store.collection(mn_users).create({ email: "ana@x.io", ...password } as never);
  const root = await app.store.collection("_superusers").create({ email: "root@x.io", ...password });
  const tokens = { ana: await tokenFor(db, "mn_users", ana), root: await tokenFor(db, "_superusers", root) };
  const send = async (method: string, query: Record<string, string>, opts: {
    as?: keyof typeof tokens;
    body?: unknown;
    collection?: string;
  } = {}) => {
    const r = await app.http.request(
      `/api/collections/${opts.collection ?? "mn_tasks"}/records?${new URLSearchParams(query)}`,
      {
        method,
        headers: { "content-type": "application/json", ...(opts.as ? { Authorization: tokens[opts.as] } : {}) },
        body: method === "DELETE" ? undefined : JSON.stringify(opts.body ?? {}),
      },
    );
    return { status: r.status, json: await r.json() };
  };
  const tasks = app.store.collection(mn_tasks);
  const add = (n: number, owner = ana.id, status = "new") => tasks.create({ n, owner, status, tags: [] });
  const numbers = async (where: Where) =>
    (await tasks.query().where(where).orderBy("n").all()).map((t) => t.n as number);
  return { app, tasks, add, numbers, send, ana };
}
const reset = () => void (seen.length = 0);

Deno.test("PATCH ?filter= updates the caller's matching records, up to limit, through rules and hooks", async () => {
  const t = await setup();
  for (const n of [1, 2, 3]) await t.add(n);
  await t.add(4, "bob");
  await t.add(5, t.ana.id, "old");
  reset();
  const q = { filter: 'status="new"', limit: "2" };
  const paid = { as: "ana", body: { status: "paid", "n+": 10 } } as const;
  // Bob's also matches and is readable, but it is neither written nor counted, nor is it "more".
  assertEquals(await t.send("PATCH", q, paid), { status: 200, json: { updated: 2, hasMore: true } });
  assertEquals((await t.send("PATCH", q, paid)).json, { updated: 1, hasMore: false });
  assertEquals((await t.send("PATCH", q, paid)).json, { updated: 0, hasMore: false });
  assertEquals(await t.numbers({ status: { equals: "paid" } }), [11, 12, 13]);
  assertEquals(seen, ["update 11", "update 12", "update 13"]);
  assertEquals(await t.numbers({ status: { equals: "new" } }), [4]);
});

Deno.test("a filter does not reach what the caller cannot read", async () => {
  const t = await setup();
  const own = await t.add(1);
  await t.app.store.collection(mn_tasks).update(own.id, { owner: "private", note: "s3cret" });
  assertEquals((await t.send("DELETE", { filter: "n=1" }, { as: "ana" })).json, { deleted: 0, hasMore: false });
  // Hidden fields and @request/@collection answer as in a list.
  assertEquals((await t.send("DELETE", { filter: 'note~"s3"' }, { as: "ana" })).status, 400);
  assertEquals((await t.send("DELETE", { filter: "@collection.mn_users.id != ''" }, { as: "ana" })).status, 403);
  assertEquals(await t.tasks.count(), 1);
});

Deno.test("a filter is mandatory and a limit is a positive number of at most 1000", async () => {
  const t = await setup();
  await t.add(1);
  for (const method of ["PATCH", "DELETE"]) {
    const message = `Failed to ${method === "PATCH" ? "update" : "delete"} records.`;
    for (const q of [{}, { filter: "" }, { filter: "  " }] as Record<string, string>[]) {
      const r = await t.send(method, q, { as: "root" });
      assertEquals([r.status, r.json.message, r.json.data.filter.code], [400, message, "validation_required"]);
    }
    for (const limit of ["0", "-1", "all", ""]) {
      const r = await t.send(method, { filter: "n>0", limit }, { as: "root" });
      assertEquals([r.status, r.json.data.limit.code], [400, "validation_invalid_value"]);
    }
    assertEquals((await t.send(method, { filter: "nope=1" }, { as: "root" })).status, 400);
  }
  const r = await t.send("PATCH", { filter: "n>0", limit: "999999" }, { as: "root", body: { n: 2 } });
  assertEquals(r.json, { updated: 1, hasMore: false });
});

Deno.test("nil rules are 403 and a rule that matches nothing writes nothing", async () => {
  const t = await setup();
  await t.add(1);
  const closed = { collection: "mn_closed", as: "ana" } as const;
  assertEquals((await t.send("PATCH", { filter: "n>=0" }, closed)).status, 403);
  assertEquals((await t.send("DELETE", { filter: "n>=0" }, closed)).status, 403);
  assertEquals((await t.send("PATCH", { filter: "n>0" }, { body: { n: 5 } })).json, { updated: 0, hasMore: false });
  // A fn that answers LOCKED is the nil rule for that call.
  assertEquals((await t.send("DELETE", { filter: "n>0" })).status, 403);
  assertEquals(await t.numbers({}), [1]);
});

Deno.test("one record that fails undoes them all", async () => {
  const t = await setup();
  for (const n of [5, 3, 1]) await t.add(n);
  for (const as of ["ana", "root"] as const) {
    const r = await t.send("PATCH", { filter: "n>0" }, { as, body: { "n-": 2 } });
    assertEquals([r.status, r.json.data.n.code], [400, "validation_min_number_constraint"]);
  }
  assertEquals(await t.numbers({}), [1, 3, 5]);
});

Deno.test("DELETE ?filter= deletes the matching ones and passes over what a cascade took with them", async () => {
  const t = await setup();
  const parent = await t.add(1);
  const child = await t.add(2);
  await t.tasks.update(child.id, { parent: parent.id });
  await t.add(3);
  await t.add(9);
  reset();
  assertEquals((await t.send("DELETE", { filter: "n<5" }, { as: "ana" })).json, { deleted: 2, hasMore: false });
  assertEquals(seen, ["delete 2", "delete 1", "delete 3"]);
  assertEquals((await t.send("DELETE", { filter: "n=9" }, { as: "root" })).json, { deleted: 1, hasMore: false });
});

Deno.test("files and passwords are refused for many records at once", async () => {
  const t = await setup();
  const form = new FormData();
  form.append("doc", new File(["x"], "a.txt"));
  const r = await t.app.http.request("/api/collections/mn_tasks/records?filter=n%3E0", { method: "PATCH", body: form });
  assertEquals([r.status, Object.keys((await r.json()).data)], [400, ["doc"]]);
  const users = t.app.store.collection(mn_users);
  await assertRejects(
    () => users.updateWhere({ email: { like: "x.io" } }, { password: "12345678", passwordConfirm: "12345678" }),
    ApiError,
  );
});

Deno.test("store.updateWhere and deleteWhere: the same limits, and a where that says nothing is refused", async () => {
  const t = await setup();
  for (const n of [1, 2, 3]) await t.add(n);
  const tags = ["a"];
  assertEquals(await t.tasks.updateWhere({ n: { less_than: 3 } }, { tags }), { updated: 2, hasMore: false });
  assertEquals(await t.tasks.deleteWhere({ n: { greater_than: 0 } }, { limit: 2 }), { deleted: 2, hasMore: true });
  const nothing: Where[] = [
    {},
    { and: [] },
    { and: [{}] },
    { or: [{ n: { equals: 1 } }, {}] },
    { n: { equals: undefined } },
    { n: undefined },
  ];
  for (const where of nothing) {
    const e = await assertRejects(() => t.tasks.deleteWhere(where), ApiError);
    assertEquals(e.data.filter.code, "validation_required");
  }
  assertEquals(await t.tasks.count(), 1);
});
