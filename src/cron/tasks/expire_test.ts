import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import type { CollectionConfig } from "../../core/types.ts";
import { defineCollection } from "../../core/define.ts";
import { badRequest } from "../../core/errors.ts";
import { registerCollections } from "../../core/registry.ts";
import { stamp } from "../../core/time.ts";
import { onRecordEvent } from "../../engine/events.ts";
import { applyOps, configToSnapshot, diff } from "../../migrations/mod.ts";
import { exportCollection } from "../../collections/export.ts";
import { MemoryStorage } from "../../files/storage.ts";
import { createStore } from "../../store/mod.ts";
import { createApp } from "../../app.ts";
import { openDb } from "../../core/db.ts";
import { dbWith } from "../../testing/mod.ts";
import { CLEANUP_BATCH } from "./batched_delete.ts";
import { expireRecords } from "./expire.ts";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const ago = (ms: number) => new Date(Date.now() - ms);

const ex_carts = defineCollection({
  slug: "ex_carts",
  fields: [{ name: "note", type: "text" }],
  expire: { field: "updated", after: "30d" },
});
const ex_users = defineCollection({
  slug: "ex_users",
  fields: [{ name: "guest", type: "checkbox" }],
  expire: { field: "created", after: "2w", where: { guest: { equals: true } } },
});
const ex_links = defineCollection({
  slug: "ex_links",
  fields: [{ name: "until", type: "date" }],
  expire: { field: "until", after: "0h" },
});
const ex_docs = defineCollection({
  slug: "ex_docs",
  fields: [{ name: "name", type: "text" }, { name: "file", type: "file" }],
  hooks: {
    beforeDelete: [({ doc }) => {
      if (doc.name === "refused") throw badRequest("keep it");
      if (doc.name === "broken") throw new Error("hook bug");
    }],
  },
  expire: { field: "updated", after: "1d" },
});
const ex_orders = defineCollection({
  slug: "ex_orders",
  fields: [{ name: "doc", type: "relationship", relationTo: "ex_docs", required: true }],
});
const all: CollectionConfig[] = [ex_carts, ex_users, ex_links, ex_docs, ex_orders];
registerCollections(...all);

async function setup() {
  const db = await dbWith(all);
  const storage = new MemoryStorage();
  const store = createStore(db, storage);
  const age = (slug: string, id: string, ms: number) =>
    void db.prepare(`UPDATE "${slug}" SET created = ?, updated = ? WHERE id = ?`).run(
      stamp(ago(ms)),
      stamp(ago(ms)),
      id,
    );
  const ids = (slug: string) =>
    (db.prepare(`SELECT id FROM "${slug}" ORDER BY id`).all() as { id: string }[]).map((r) => r.id);
  return { db, storage, store, age, ids };
}

Deno.test("expire is checked when the collection is defined and when it is registered", () => {
  const fields: CollectionConfig["fields"] = [
    { name: "name", type: "text" },
    { name: "at", type: "date" },
    { name: "secret", type: "date", hidden: true },
  ];
  const bad = (expire: unknown, why: string) => {
    const c = { slug: "ex_bad", fields, expire } as CollectionConfig;
    assertThrows(() => defineCollection(c), Error, why);
    assertThrows(() => registerCollections(c), Error, why);
  };
  bad({ field: "name", after: "1d" }, "date field");
  bad({ field: "nope", after: "1d" }, "date field");
  bad({ field: "secret", after: "1d" }, "date field");
  for (const after of ["30", "30 days", "1.5d", "-1d", "1y", "", undefined]) {
    bad({ field: "at", after }, "whole number");
  }
  bad({ field: "updated", after: "0d" }, "every record");
  bad({ field: "at", after: "1d", where: { nope: { equals: 1 } } }, "nope");
  bad({ field: "at", after: "1d", where: { or: [{ "name.x": { equals: 1 } }] } }, "not a relation");
  // The compiler would drop it, and every record would expire.
  bad({ field: "at", after: "1d", where: { name: { equals: undefined } } }, "no value");
  defineCollection({ slug: "ex_ok", fields, expire: { field: "at", after: "0h" } } as CollectionConfig);
});

Deno.test("the index of expire.field comes and goes with the migration diff", () => {
  const base: CollectionConfig = { slug: "ex_mig", fields: [{ name: "at", type: "date" }] };
  const expire = { field: "at", after: "1d" } as const;
  const before = configToSnapshot([base]), after = configToSnapshot([{ ...base, expire }]);
  const ops = diff(before, after);
  const index = { name: "exp_ex_mig_at", fields: ["at"], unique: false };
  assertEquals(ops, [{ op: "addIndex", slug: "ex_mig", index }]);
  assertEquals(applyOps(before, ops), after);
  assertEquals(diff(after, before), [{ op: "dropIndex", slug: "ex_mig", name: "exp_ex_mig_at" }]);
  // One the collection already declares serves it; a partial one does not.
  const own = (where?: string) => ({ ...base, indexes: [{ fields: ["at", "id"], where }] });
  assertEquals(diff(configToSnapshot([own()]), configToSnapshot([{ ...own(), expire }])), []);
  assertEquals(diff(configToSnapshot([own("at > ''")]), configToSnapshot([{ ...own("at > ''"), expire }])).length, 1);
  assertEquals(exportCollection({ ...base, expire }, []).indexes, [
    "CREATE INDEX `exp_ex_mig_at` ON `ex_mig` (`at`)",
  ]);
});

Deno.test("plain collections: every expired record goes, across batches, each with its delete event", async () => {
  const { db, store, ids, age } = await setup();
  const old = stamp(ago(31 * DAY));
  const ins = db.prepare(`INSERT INTO ex_carts (id, created, updated, note) VALUES (?, ?, ?, '')`);
  const n = CLEANUP_BATCH * 2 + 7;
  for (let i = 0; i < n; i++) ins.run(`old${i}`, old, old);
  const fresh = await store.collection(ex_carts).create({ note: "fresh" });
  const almost = await store.collection(ex_carts).create({ note: "29 days" });
  age("ex_carts", almost.id, 29 * DAY);
  const gone: string[] = [];
  const off = onRecordEvent({
    deleting: (e) => {
      // Like the realtime: the row is still there when the listener looks.
      assert(db.prepare(`SELECT 1 FROM ex_carts WHERE id = ?`).get(e.id));
      return Promise.resolve(() => void gone.push(e.id));
    },
  });
  try {
    assertEquals(await expireRecords(store), n);
  } finally {
    off();
  }
  assertEquals(ids("ex_carts"), [almost.id, fresh.id].sort());
  assertEquals([gone.length, new Set(gone).size], [n, n]);
  assertEquals(await expireRecords(store), 0);
});

Deno.test("expire.where narrows what goes", async () => {
  const { store, ids, age } = await setup();
  const users = store.collection(ex_users);
  const guest = await users.create({ guest: true }), member = await users.create({ guest: false });
  const recent = await users.create({ guest: true });
  age("ex_users", guest.id, 15 * DAY);
  age("ex_users", member.id, 15 * DAY);
  assertEquals(await expireRecords(store), 1);
  assertEquals(ids("ex_users"), [member.id, recent.id].sort());
});

Deno.test("a date field: an empty one never expires, and an offset it was sent with counts", async () => {
  const { store, ids } = await setup();
  const links = store.collection(ex_links);
  const add = async (until: string) => (await links.create({ until })).id;
  const past = await add(stamp(ago(HOUR)));
  const empty = await add("");
  const future = await add(stamp(ago(-HOUR)));
  // An hour from now, as a clock ten hours behind UTC writes it: the text alone sorts before now.
  const local = stamp(ago(9 * HOUR)).replace("Z", "-10:00");
  const offset = await add(local);
  assertEquals(await expireRecords(store), 1);
  assertEquals(ids("ex_links"), [empty, future, offset].sort());
  assert(!ids("ex_links").includes(past));
});

Deno.test("files, hooks and relations: through the store; what is refused stays and the rest still goes", async () => {
  const { store, storage, ids, age } = await setup();
  const docs = store.collection(ex_docs);
  const add = async (name: string, file?: File) => {
    const d = await docs.create({ name, ...(file ? { file } : {}) });
    age("ex_docs", d.id, 2 * DAY);
    return d.id;
  };
  const refused = await add("refused");
  const used = await add("used");
  await store.collection(ex_orders).create({ doc: used });
  await add("with file", new File(["x"], "a.txt", { type: "text/plain" }));
  const fresh = (await docs.create({ name: "fresh" })).id;
  const blobs = async () => (await Array.fromAsync(storage.list(""))).length;
  assertEquals(await blobs(), 1);
  assertEquals(await expireRecords(store), 1);
  assertEquals(ids("ex_docs"), [refused, used, fresh].sort());
  // The files go after the commit, on their own.
  for (let i = 0; i < 50 && await blobs(); i++) await new Promise((r) => setTimeout(r, 5));
  assertEquals(await blobs(), 0);
});

Deno.test("a hook that breaks fails the run at the end, after the other records", async () => {
  const { store, ids, age } = await setup();
  const docs = store.collection(ex_docs);
  const broken = await docs.create({ name: "broken" }), fine = await docs.create({ name: "fine" });
  age("ex_docs", broken.id, 3 * DAY);
  age("ex_docs", fine.id, 2 * DAY);
  const cart = await store.collection(ex_carts).create({});
  age("ex_carts", cart.id, 40 * DAY);
  await assertRejects(
    () => expireRecords(store),
    Error,
    "ex_docs: 1 record(s) could not be deleted, the first: hook bug",
  );
  assertEquals([ids("ex_docs"), ids("ex_carts")], [[broken.id], []]);
});

Deno.test("the hourly cleanup job runs it, and an aborted one stops", async () => {
  const db = await dbWith(all);
  const app = createApp({ db, auxDb: openDb(), adminUiDir: false });
  const cart = await app.store.collection(ex_carts).create({});
  db.prepare(`UPDATE ex_carts SET updated = ? WHERE id = ?`).run(stamp(ago(31 * DAY)), cart.id);
  await assertRejects(() => expireRecords(app.store, AbortSignal.abort(new Error("canceled"))), Error, "canceled");
  assertEquals(await app.store.collection(ex_carts).count(), 1);
  await app.queue.runNow("__denobaseCleanup__");
  await app.queue.drain();
  assertEquals(await app.store.collection(ex_carts).count(), 0);
  await app.terminate();
});
