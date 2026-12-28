import { assert, assertEquals, assertRejects } from "@std/assert";
import { inTransaction, tx } from "../core/db.ts";
import { defineCollection } from "../core/define.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import type { AuthUser } from "../core/types.ts";
import { type BlobBody, type BlobMeta, MemoryStorage } from "../files/storage.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");

/** What the rules and hooks of this file read, set by each test. */
let allowed = true;
let hookFails = false;
let hookFile: File | undefined;

const sg_docs = defineCollection({
  slug: "sg_docs",
  fields: [
    { name: "title", type: "text", required: true },
    { name: "files", type: "file", maxSelect: 3 },
    { name: "cover", type: "file" },
  ],
  access: { read: () => true, create: () => allowed, update: () => allowed },
  hooks: {
    beforeChange: [() => {
      if (hookFails) throw new ApiError(400, "refused by the hook");
    }],
  },
});
const sg_made = defineCollection({
  slug: "sg_made",
  fields: [{ name: "title", type: "text", required: true }, { name: "files", type: "file", maxSelect: 3 }],
  hooks: {
    beforeValidate: [({ data }) => ({
      ...data,
      title: data.title || "from the hook",
      ...(hookFile ? { files: [hookFile] } : {}),
    })],
  },
});
const sg_users = defineCollection({
  slug: "sg_users",
  auth: true,
  fields: [{ name: "name", type: "text" }],
  access: { read: () => true, create: () => true, update: () => true },
});
registerCollections(sg_docs, sg_made, sg_users);

/** Runs a step in the middle of each upload and notes whether the write held its transaction then. */
class WatchedStorage extends MemoryStorage {
  during?: () => Promise<unknown>;
  held: boolean[] = [];
  inTx: () => boolean = () => false;
  override async put(key: string, body: BlobBody, meta: BlobMeta): Promise<void> {
    this.held.push(this.inTx());
    const step = this.during;
    this.during = undefined;
    await step?.();
    await super.put(key, body, meta);
  }
}

async function setup() {
  [allowed, hookFails, hookFile] = [true, false, undefined];
  const db = await dbWith([sg_docs, sg_made, sg_users]);
  const storage = new WatchedStorage();
  storage.inTx = () => inTransaction(db);
  const store = createStore(db, storage);
  const names = () => [...storage.files.keys()].map((k) => k.slice(k.lastIndexOf("/") + 1)).sort();
  return { db, storage, store, names, docs: store.collection(sg_docs), guest: store.as(null).collection(sg_docs) };
}
const txt = (name: string) => new File(["hi"], name, { type: "text/plain" });

Deno.test("an upload runs outside the transaction: other writes go through while it lasts", async () => {
  const t = await setup();
  t.storage.during = () => t.docs.create({ title: "meanwhile" });
  const d = await t.docs.create({ title: "slow", files: [txt("a.txt"), txt("b.txt")] });
  assertEquals(t.storage.held, [false, false]);
  assertEquals((await t.docs.query().orderBy("@rowid").all()).map((x) => x.title), ["meanwhile", "slow"]);
  assertEquals(t.names(), [...d.files].sort());
  t.storage.during = () => t.docs.create({ title: "again" });
  const u = await t.docs.update(d.id, { files: [d.files[1], txt("c.txt")] });
  assertEquals(t.storage.held, [false, false, false]);
  assertEquals(t.names(), [...u.files].sort());
});

Deno.test("the rule is checked again when writing: access lost during the upload refuses it and drops the file", async () => {
  const t = await setup();
  const d = await t.docs.create({ title: "x", cover: txt("old.txt") });
  const kept = t.names();
  const lose = () => Promise.resolve(allowed = false);
  t.storage.during = lose;
  let e = await assertRejects(() => t.guest.update(d.id, { cover: txt("new.txt") }), ApiError);
  assertEquals([e.status, t.names()], [404, kept]);
  allowed = true;
  t.storage.during = lose;
  e = await assertRejects(() => t.guest.create({ title: "y", cover: txt("new.txt") }), ApiError);
  assertEquals([e.status, e.message, t.names()], [400, "Failed to create record.", kept]);
  assertEquals((await t.docs.get(d.id)).cover, d.cover);
});

Deno.test("a write that is refused uploads nothing, and answers the same errors in the same order", async () => {
  const t = await setup();
  allowed = false;
  const denied = await assertRejects(() => t.guest.create({ title: "", files: [txt("a.txt")] }), ApiError);
  assertEquals([denied.message, denied.data], ["Failed to create record.", {}]);
  allowed = true;
  const invalid = await assertRejects(() => t.guest.create({ title: "", files: [txt("a.txt")] }), ApiError);
  assertEquals(invalid.data, { title: { code: "validation_required", message: "Cannot be blank." } });
  assertEquals(t.storage.held, []);
  hookFails = true;
  const hook = await assertRejects(() => t.guest.create({ title: "x", files: [txt("a.txt")] }), ApiError);
  assertEquals([hook.message, t.names()], ["refused by the hook", []]);
});

Deno.test("a storage that fails leaves no file and no row", async () => {
  const t = await setup();
  t.storage.during = () => Promise.reject(new Error("bucket down"));
  await assertRejects(() => t.docs.create({ title: "x", files: [txt("a.txt"), txt("b.txt")] }), Error, "bucket down");
  assertEquals([await t.docs.count(), t.names()], [0, []]);
});

Deno.test("a file replaced by another write during the upload is not left behind", async () => {
  const t = await setup();
  const d = await t.docs.create({ title: "x", cover: txt("first.txt") });
  t.storage.during = () => t.docs.update(d.id, { cover: txt("second.txt") });
  const u = await t.docs.update(d.id, { cover: txt("third.txt") });
  assertEquals(t.names(), [u.cover]);
  // Appending is resolved against the row as it is when writing, not as it was before the upload.
  const list = await t.docs.create({ title: "y", files: [txt("a.txt")] });
  t.storage.during = () => t.docs.update(list.id, { "files+": [txt("b.txt")] } as never);
  assertEquals((await t.docs.update(list.id, { "files+": [txt("c.txt")] } as never)).files.length, 3);
});

Deno.test("a record deleted during the upload answers 404 and keeps no file", async () => {
  const t = await setup();
  const d = await t.docs.create({ title: "x", cover: txt("first.txt") });
  t.storage.during = () => t.docs.delete(d.id);
  const e = await assertRejects(() => t.docs.update(d.id, { cover: txt("late.txt") }), ApiError);
  assertEquals([e.status, t.names()], [404, []]);
});

Deno.test("the same file in two fields, or twice in one, is stored once per use", async () => {
  const t = await setup();
  const f = txt("same.txt");
  const d = await t.docs.create({ title: "x", files: [f, f], cover: f });
  assertEquals(new Set([...d.files, d.cover]).size, 3);
  assertEquals(t.names(), [...d.files, d.cover].sort());
});

Deno.test("what a hook adds is stored inside the transaction, and what it replaces is dropped", async () => {
  const t = await setup();
  const made = t.store.collection(sg_made);
  // The hook mends the missing title, so the file still travels before the transaction.
  const a = await made.create({ files: [txt("a.txt")] } as never);
  assertEquals([a.title, t.storage.held, t.names()], ["from the hook", [false], a.files]);
  hookFile = txt("hook.txt");
  const b = await made.create({ title: "b", files: [txt("b.txt")] });
  assertEquals(t.storage.held, [false, false, true]);
  assertEquals(t.names(), [...a.files, ...b.files].sort());
});

Deno.test("inside a caller's transaction the upload stays all or nothing with it", async () => {
  const t = await setup();
  const d = await t.docs.create({ title: "x", cover: txt("old.txt") });
  const before = t.names();
  await assertRejects(
    () =>
      tx(t.db, async () => {
        await t.docs.create({ title: "y", files: [txt("a.txt")] });
        await t.docs.update(d.id, { cover: txt("new.txt") });
        assertEquals(t.names().length, 3);
        throw new Error("undo");
      }),
    Error,
    "undo",
  );
  assertEquals(t.names(), before);
  assertEquals(await t.docs.count(), 1);
});

Deno.test("a password is hashed before the transaction, and the old one is checked against the current row", async () => {
  const t = await setup();
  const users = t.store.collection(sg_users);
  const done: string[] = [];
  const account = users.create(
    { email: "a@x.io", password: "12345678", passwordConfirm: "12345678" } as never,
  ).then((u) => (done.push("user"), u));
  await Promise.all([account, t.docs.create({ title: "x" }).then(() => done.push("doc"))]);
  // Asked for later, written first: the hash did not hold the queue of writes.
  assertEquals(done, ["doc", "user"]);
  const user = await account;
  const self: AuthUser = { id: user.id, collection: "sg_users", record: user };
  const change = (oldPassword: string, password: string) =>
    t.store.as(self).collection(sg_users).update(user.id, { oldPassword, password, passwordConfirm: password });
  await change("12345678", "abcdefgh");
  const e = await assertRejects(() => change("12345678", "ijklmnop"), ApiError);
  assertEquals(e.data.oldPassword.code, "validation_invalid_old_password");
  // Two changes from the same old password: the second finds it already changed.
  const both = await Promise.allSettled([change("abcdefgh", "11111111"), change("abcdefgh", "22222222")]);
  assertEquals(both.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  assert(both.some((r) => r.status === "rejected" && (r.reason as ApiError).status === 400));
});
