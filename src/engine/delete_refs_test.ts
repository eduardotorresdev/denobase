import { assertEquals, assertRejects } from "@std/assert";
import { defineCollection } from "../core/define.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { onRecordEvent } from "./events.ts";

/** What the hooks saw, in order. */
const seen: string[] = [];

const dr_tags = defineCollection({
  slug: "dr_tags",
  fields: [{ name: "name", type: "text" }],
  hooks: { afterDelete: [({ id }) => void seen.push(`tag gone ${id}`)] },
});
const dr_posts = defineCollection({
  slug: "dr_posts",
  fields: [
    { name: "title", type: "text" },
    { name: "tag", type: "relationship", relationTo: "dr_tags" },
    { name: "tags", type: "relationship", relationTo: "dr_tags", hasMany: true },
    { name: "main", type: "relationship", relationTo: "dr_tags", hasMany: true, required: true },
  ],
  hooks: { afterChange: [({ operation, doc }) => void seen.push(`post ${operation} ${doc.title}`)] },
});
const dr_required = defineCollection({
  slug: "dr_required",
  fields: [{ name: "tag", type: "relationship", relationTo: "dr_tags", required: true }],
});
// A tree and two collections pointing at each other, both cascading.
const dr_nodes = defineCollection({
  slug: "dr_nodes",
  fields: [{ name: "parent", type: "relationship", relationTo: "dr_nodes", cascadeDelete: true }],
});
const dr_left = defineCollection({
  slug: "dr_left",
  fields: [{ name: "right", type: "relationship", relationTo: "dr_right", required: true, cascadeDelete: true }],
});
const dr_right = defineCollection({
  slug: "dr_right",
  fields: [
    { name: "left", type: "relationship", relationTo: "dr_left", cascadeDelete: true },
    { name: "lefts", type: "relationship", relationTo: "dr_left", hasMany: true, cascadeDelete: true },
  ],
});
const all = [dr_tags, dr_posts, dr_required, dr_nodes, dr_left, dr_right];
registerCollections(...all);

async function setup() {
  const db = await dbWith(all);
  const store = createStore(db);
  const [a, b] = [
    await store.collection(dr_tags).create({ name: "a" }),
    await store.collection(dr_tags).create({ name: "b" }),
  ];
  seen.length = 0;
  return { db, store, a, b };
}

Deno.test("deleting a record clears it from optional and list relations, with hooks and events", async () => {
  const { db, store, a, b } = await setup();
  const posts = store.collection(dr_posts);
  const p = await posts.create({ title: "p", tag: a.id, tags: [b.id, a.id], main: [b.id, a.id] });
  const other = await posts.create({ title: "other", tag: b.id, tags: [b.id], main: [b.id] });
  seen.length = 0;
  const events: string[] = [];
  const off = onRecordEvent({
    changed: (e) => e.db === db ? void events.push(`${e.action} ${e.collection.slug}`) : undefined,
    deleting: (e) => Promise.resolve(() => void events.push(`${e.action} ${e.collection.slug}`)),
  });
  try {
    await store.collection(dr_tags).delete(a.id);
  } finally {
    off();
  }
  const after = await posts.get(p.id);
  assertEquals([after.tag, after.tags, after.main], ["", [b.id], [b.id]]);
  assertEquals((await posts.get(other.id)).updated, other.updated);
  // One update per relation that held it, as in PB, then the delete itself.
  assertEquals(seen, ["post update p", "post update p", "post update p", `tag gone ${a.id}`]);
  assertEquals(events, ["update dr_posts", "update dr_posts", "update dr_posts", "delete dr_tags"]);
});

Deno.test("a required relation refuses the delete with PB's 400 and nothing changes", async () => {
  const { store, a, b } = await setup();
  const tags = store.collection(dr_tags);
  const message = "Failed to delete record. Make sure that the record is not part of a required relation reference.";
  const p = await store.collection(dr_posts).create({ title: "p", tag: a.id, main: [b.id] });
  await store.collection(dr_required).create({ tag: a.id });
  for (const id of [a.id, b.id]) {
    const e = await assertRejects(() => tags.delete(id), ApiError);
    assertEquals([e.status, e.message, e.data], [400, message, {}]);
  }
  assertEquals(await tags.count(), 2);
  assertEquals((await store.collection(dr_posts).get(p.id)).tag, a.id);
});

Deno.test("a table the collections do not declare that still points at the record answers the same 400", async () => {
  const { db, store, a } = await setup();
  db.exec(`CREATE TABLE dr_raw (tag TEXT REFERENCES dr_tags(id))`);
  db.prepare("INSERT INTO dr_raw VALUES (?)").run(a.id);
  const e = await assertRejects(() => store.collection(dr_tags).delete(a.id), ApiError);
  assertEquals(e.status, 400);
});

Deno.test("cascadeDelete deletes what pointed only at the record, through a chain longer than the hook guard", async () => {
  const { store } = await setup();
  const nodes = store.collection(dr_nodes);
  const root = await nodes.create({});
  const kept = await nodes.create({});
  let parent = root.id;
  for (let i = 0; i < 150; i++) parent = (await nodes.create({ parent })).id;
  for (let i = 0; i < 150; i++) await nodes.create({ parent: root.id });
  await nodes.delete(root.id);
  assertEquals((await nodes.find()).map((n) => n.id), [kept.id]);
});

Deno.test("cascadeDelete over records pointing at each other or at themselves ends", async () => {
  const { store } = await setup();
  const left = store.collection(dr_left), right = store.collection(dr_right), nodes = store.collection(dr_nodes);
  const r = await right.create({});
  const l = await left.create({ right: r.id });
  await right.update(r.id, { left: l.id, lefts: [l.id] });
  await left.delete(l.id);
  assertEquals([await left.count(), await right.count()], [0, 0]);
  const self = await nodes.create({});
  await nodes.update(self.id, { parent: self.id });
  await nodes.delete(self.id);
  assertEquals(await nodes.count(), 0);
});

Deno.test("a list relation under cascadeDelete deletes its record only when nothing is left in it", async () => {
  const { store } = await setup();
  const left = store.collection(dr_left), right = store.collection(dr_right);
  const hub = await right.create({});
  const [x, y] = [await left.create({ right: hub.id }), await left.create({ right: hub.id })];
  const r = await right.create({ lefts: [x.id, y.id] });
  await left.delete(x.id);
  assertEquals((await right.get(r.id)).lefts, [y.id]);
  await left.delete(y.id);
  assertEquals(await right.findOne(r.id), undefined);
});
