import { assertEquals, assertRejects } from "@std/assert";
import { type ApiError, type AuthUser, createApp, defineCollection, LOCKED, registerCollections } from "../../mod.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");
const person = defineCollection({
  slug: "ct_person",
  auth: true,
  fields: [{ name: "nome", type: "text" }],
  access: { read: () => true },
});
const to = { name: "person", type: "relationship", relationTo: "ct_person" } as const;
const order = defineCollection({
  slug: "ct_order",
  fields: [
    { name: "status", type: "text" },
    to,
    { ...to, name: "secret", hidden: true },
    { ...to, name: "guarded", access: { read: () => false } },
  ],
  access: { read: () => true },
});
// Each reader sees their own; a guest, through the join of the rule, none.
const note = defineCollection({
  slug: "ct_note",
  fields: [to, { name: "owner", type: "relationship", relationTo: "ct_person" }],
  access: { read: ({ user }) => user ? { "owner.nome": { equals: user.record.nome } } : false },
});
const team = defineCollection({
  slug: "ct_team",
  fields: [{ name: "people", type: "relationship", relationTo: "ct_person", hasMany: true }],
  access: { read: () => true },
});
const vault = defineCollection({ slug: "ct_vault", fields: [to], access: { read: LOCKED } });
// Has a field of its own called count.
const box = defineCollection({
  slug: "ct_box",
  fields: [{ name: "count", type: "number" }],
  access: { read: () => true },
});
const item = defineCollection({
  slug: "ct_item",
  fields: [{ name: "box", type: "relationship", relationTo: "ct_box" }],
  access: { read: () => true },
});
const all = [person, order, note, team, vault, box, item];

async function setup() {
  registerCollections(...all);
  const db = await dbWith(all);
  const app = createApp({ db, adminUiDir: false, mcp: { enabled: false } });
  const { store } = app;
  const add = (c: string, data: Record<string, unknown>) => store.collection(c).create(data);
  const signUp = (nome: string) =>
    add("ct_person", { nome, email: `${nome}@x.io`, password: "secret123", passwordConfirm: "secret123" });
  const ana = await signUp("ana"), bia = await signUp("bia");
  await signUp("caio");
  for (const [status, p] of [["paid", ana], ["paid", ana], ["open", ana], ["open", bia]] as const) {
    await add("ct_order", { status, person: p.id, secret: p.id, guarded: p.id });
  }
  for (const [p, owner] of [[ana, ana], [ana, bia], [bia, bia]]) {
    await add("ct_note", { person: p.id, owner: owner.id });
  }
  await add("ct_team", { people: [ana.id, bia.id] });
  await add("ct_team", { people: [bia.id] });
  await add("ct_vault", { person: ana.id });
  const token = await tokenFor(db, "ct_person", ana);
  const get = async (path: string, auth = "") => {
    const r = await app.http.request(`/api/collections/${path}`, { headers: { Authorization: auth } });
    return { status: r.status, body: await r.json() };
  };
  return { store, add, get, ana, token };
}
const LIST = "ct_person/records?sort=nome&count=";
// deno-lint-ignore no-explicit-any
const counts = (r: { body: any }) => r.body.items.map((i: any) => i.count);

Deno.test("count: single and list back relations, 0 where nothing points, on list and view", async () => {
  const { get, ana } = await setup();
  const r = await get(`${LIST}ct_team_via_people, ct_order_via_person`);
  assertEquals(counts(r), [
    { ct_order_via_person: 3, ct_team_via_people: 1 },
    { ct_order_via_person: 1, ct_team_via_people: 2 },
    { ct_order_via_person: 0, ct_team_via_people: 0 },
  ]);
  const one = await get(`ct_person/records/${ana.id}?count=ct_order_via_person&fields=nome,count.ct_order_via_person`);
  assertEquals(one.body, { nome: "ana", count: { ct_order_via_person: 3 } });
  assertEquals("count" in (await get("ct_person/records")).body.items[0], false);
});

Deno.test("count: the related collection's list rule applies inside it", async () => {
  const { get, store, token } = await setup();
  const names = "ct_note_via_person,ct_vault_via_person";
  // A rule that rejects counts 0, a nil rule leaves the name out, as expand does.
  assertEquals(counts(await get(LIST + names)), Array(3).fill({ ct_note_via_person: 0 }));
  assertEquals(counts(await get(LIST + names, token)), [
    { ct_note_via_person: 1 },
    { ct_note_via_person: 0 },
    { ct_note_via_person: 0 },
  ]);
  const root: AuthUser = { id: "su", collection: "_superusers", record: { id: "su" } };
  const seen = await store.as(root).collection("ct_person").find({
    orderBy: [{ field: "nome" }],
    withCount: names.split(","),
  });
  assertEquals(seen.map((d) => d.count), [
    { ct_note_via_person: 2, ct_vault_via_person: 1 },
    { ct_note_via_person: 1, ct_vault_via_person: 0 },
    { ct_note_via_person: 0, ct_vault_via_person: 0 },
  ]);
});

Deno.test("count: an unknown, hidden or guarded relation is a 400, on an empty page too", async () => {
  const { get, store } = await setup();
  for (
    const name of ["nope_via_person", "ct_order_via_status", "nome", "ct_order_via_secret", "ct_order_via_guarded"]
  ) {
    assertEquals((await get(LIST + name)).status, 400, name);
    assertEquals((await get(`${LIST}${name}&filter=nome='nobody'`)).status, 400, name);
  }
  assertEquals((await store.collection("ct_person").find({ withCount: ["ct_order_via_secret"] })).length, 3);
  const e = await assertRejects(() => store.collection("ct_person").find({ withCount: ["nome"] }));
  assertEquals((e as ApiError).status, 400);
});

Deno.test("count: a field called count keeps its place, the counts go to @count", async () => {
  const { get, add, store } = await setup();
  const b = await add("ct_box", { count: 7 });
  await add("ct_item", { box: b.id });
  const [r] = (await get("ct_box/records?count=ct_item_via_box")).body.items;
  assertEquals([r.count, r["@count"]], [7, { ct_item_via_box: 1 }]);
  const typed = await store.collection(box).query().withCount("ct_item_via_box").first();
  const n: number = typed!["@count"].ct_item_via_box;
  assertEquals([typed!.count, n], [7, 1]);
});

Deno.test("count: the builder types it", async () => {
  const { store } = await setup();
  const people = await store.collection(person).query().where("nome", "equals", "ana").withCount("ct_order_via_person")
    .all();
  const n: number = people[0].count.ct_order_via_person;
  assertEquals([people.length, n], [1, 3]);
});
