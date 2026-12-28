import { assertEquals, assertRejects } from "@std/assert";
import { type ApiError, createApp, defineCollection, find, LOCKED, makeReq, registerCollections } from "../../mod.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");
const customer = defineCollection({
  slug: "qr_customer",
  auth: true,
  fields: [{ name: "nome", type: "text" }, { name: "note", type: "text", hidden: true }],
  access: { read: () => true },
});
const ref = { name: "customer", type: "relationship", relationTo: "qr_customer" } as const;
const order = defineCollection({
  slug: "qr_order",
  fields: [ref, { name: "code", type: "text" }, { name: "extra", type: "json" }],
  access: { read: () => true },
});
const payment = defineCollection({
  slug: "qr_payment",
  fields: [ref, { name: "value", type: "number" }],
  // Each customer sees their own payments.
  access: { read: ({ user }) => (user ? { customer: { equals: user.id } } : false) },
});
const vault = defineCollection({ slug: "qr_vault", fields: [ref], access: { read: LOCKED } });
const all = [customer, order, payment, vault];

async function setup() {
  registerCollections(...all);
  const db = await dbWith(all);
  const app = createApp({ db, adminUiDir: false, mcp: { enabled: false } });
  const add = (c: string, data: Record<string, unknown>) => app.store.collection(c).create(data);
  const signUp = (nome: string) =>
    add("qr_customer", {
      nome,
      note: "secret",
      email: `${nome}@x.io`,
      password: "secret123",
      passwordConfirm: "secret123",
    });
  const ana = await signUp("ana"), bia = await signUp("bia");
  const oa = await add("qr_order", { customer: ana.id, code: "A", extra: { deep: { n: 2 } } });
  const ob = await add("qr_order", { customer: bia.id, code: "x' || code != '" });
  for (const [c, value] of [[ana, 1], [ana, 2], [bia, 3]] as const) await add("qr_payment", { customer: c.id, value });
  const token = await tokenFor(db, "qr_customer", ana);
  const post = async (body: unknown, auth = token) => {
    const r = await app.http.request("/api/query", {
      method: "POST",
      headers: { "content-type": "application/json", Authorization: auth },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  return { app, ana, bia, oa, ob, post };
}

Deno.test("query: a later read uses what an earlier one brought, each under its own rules", async () => {
  const { ana, oa, ob, post } = await setup();
  const ask = (id: string) => ({
    order: { collection: "qr_order", id },
    customer: { collection: "qr_customer", id: "{:order.customer}", fields: "id,nome" },
    payments: { collection: "qr_payment", filter: "customer = {:order.customer} && value > 0", sort: "-value" },
  });
  const mine = await post(ask(oa.id));
  assertEquals([mine.status, Object.keys(mine.body)], [200, ["order", "customer", "payments"]]);
  assertEquals(mine.body.customer, { status: 200, body: { id: ana.id, nome: "ana" } });
  assertEquals(mine.body.payments.body.items.map((p: { value: number }) => p.value), [2, 1]);
  assertEquals(mine.body.payments.body.totalItems, 2);
  // Knowing another customer's id gives nothing the payment rule does not.
  assertEquals((await post(ask(ob.id))).body.payments.body.items, []);
  assertEquals((await post(ask(oa.id), "")).body.payments.body.items, []);
});

Deno.test("query: a value is bound, never read as filter; paths go through lists and json", async () => {
  const { ob, oa, post } = await setup();
  const r = await post({
    list: { collection: "qr_order", sort: "code" },
    hostile: { collection: "qr_order", id: ob.id },
    same: { collection: "qr_order", filter: "code = {:hostile.code}" },
    quoted: { collection: "qr_order", filter: "code = '{:hostile.code}'" },
    first: { collection: "qr_order", filter: "id = {:list.items.0.id}" },
    payment: { collection: "qr_payment", filter: "value = {:one.extra.deep.n}" },
    one: { collection: "qr_order", id: oa.id },
    deep: { collection: "qr_payment", filter: "value = {:one.extra.deep.n}" },
  });
  const ids = (name: string) => r.body[name].body.items.map((i: { id: string }) => i.id);
  assertEquals([ids("same"), ids("quoted"), ids("first")], [[ob.id], [], [oa.id]]);
  assertEquals(r.body.payment.status, 400);
  assertEquals(r.body.deep.body.totalItems, 1);
});

Deno.test("query: a failed read answers its own PB error and the others go on", async () => {
  const { oa, post } = await setup();
  const r = await post({
    missing: { collection: "qr_order", id: "nope" },
    after: { collection: "qr_order", filter: "id = {:missing.id}" },
    vault: { collection: "qr_vault" },
    unknown: { collection: "qr_nope" },
    order: { collection: "qr_order", id: oa.id },
    path: { collection: "qr_order", filter: "id = {:order.nope}" },
    object: { collection: "qr_order", filter: "id = {:order.extra}" },
    hidden: { collection: "qr_customer", filter: "note = 'secret'" },
    rule: { collection: "qr_order", filter: "@request.auth.id != ''" },
    typo: { collection: "qr_order", fitler: "code = 'A'" },
    run: { collection: "qr_order", filter: "id = {:order.id}.x" },
    none: null,
  });
  assertEquals(r.status, 200);
  assertEquals(
    Object.fromEntries(Object.entries(r.body).map(([k, v]) => [k, (v as { status: number }).status])),
    {
      ...{ missing: 404, after: 400, vault: 403, unknown: 404, order: 200, path: 400, object: 400, hidden: 400 },
      ...{ rule: 403, typo: 400, run: 400, none: 400 },
    },
  );
  assertEquals(r.body.missing.body, { status: 404, message: "The requested resource wasn't found.", data: {} });
});

Deno.test("query: the request itself: body, names and how many", async () => {
  const { post } = await setup();
  const read = { collection: "qr_order" };
  const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`r${i}`, read]));
  for (const body of ["{", "[]", "null", {}, many, { "1": read }, { "a.b": read }]) {
    assertEquals((await post(body)).status, 400, JSON.stringify(body));
  }
});

Deno.test("find: params fill the {:name} of a filter", async () => {
  const { app, ob } = await setup();
  const run = (filter: string, params?: Record<string, unknown>) =>
    find({ collection: "qr_order", req: makeReq(app.store), filter, params }).then((r) => r.items.map((i) => i.id));
  assertEquals(await run("code = {:c} && created < {:at}", { c: ob.code, at: new Date(Date.now() + 60_000) }), [ob.id]);
  assertEquals(await run("code ~ {:c}", { c: "|| CODE" }), [ob.id]);
  for (const params of [undefined, {}, { c: ["x"] }]) {
    assertEquals((await assertRejects(() => run("code = {:c}", params)) as ApiError).status, 400);
  }
});
