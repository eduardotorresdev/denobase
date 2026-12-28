import { assert, assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { cleanDirectUploads, DIRECT_PREFIX } from "../files/direct.ts";
import { MemoryStorage } from "../files/storage.ts";
import { pngOf, twoTone } from "../files/testkit.ts";
import type { S3Config } from "../settings/model.ts";
import { dbWith, startFakeS3, tokenFor } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");

const du_users = defineCollection({ slug: "du_users", auth: true, fields: [], access: { read: () => true } });
const du_docs = defineCollection({
  slug: "du_docs",
  fields: [
    { name: "title", type: "text", required: true },
    { name: "owner", type: "text" },
    { name: "file", type: "file", directUpload: true, maxSize: 1000 },
    { name: "images", type: "file", directUpload: true, maxSelect: 3, mimeTypes: ["image/png"] },
    { name: "plain", type: "file" },
  ],
  access: {
    read: () => true,
    create: ({ user, data }) => !!user && data?.owner === user.id,
    update: ({ user }) => (user ? { owner: { equals: user.id } } : false),
  },
  hooks: {
    beforeValidate: [({ data }) => {
      const f = data.file;
      if (f instanceof File) data.title = `${data.title} ${f.name} ${f.size}`;
    }],
  },
});
const du_locked = defineCollection({
  slug: "du_locked",
  fields: [{ name: "file", type: "file", directUpload: true }],
});
registerCollections(du_users, du_docs, du_locked);

const PNG = pngOf(twoTone(20, 20, "lr"));
const text = (s: string) => new TextEncoder().encode(s);

async function setup(s3?: S3Config) {
  const db = await dbWith([superusers, du_users, du_docs, du_locked]);
  const app = createApp({
    db,
    mailer: new MemoryMailer(),
    storage: new MemoryStorage(),
    ...(s3 && { settings: { s3 } }),
  });
  const person = async (email: string) => {
    const doc = await app.store.collection(du_users).create(
      { email, password: "12345678", passwordConfirm: "12345678" } as never,
    );
    return { id: doc.id, token: await tokenFor(db, "du_users", doc) };
  };
  const [ana, bob] = [await person("ana@x.io"), await person("bob@x.io")];
  const call = async (method: string, path: string, body: unknown, token = ana.token) => {
    const form = body instanceof FormData;
    const r = await app.http.request(path, {
      method,
      headers: { ...(token && { Authorization: token }), ...(!form && { "content-type": "application/json" }) },
      body: form ? body : JSON.stringify(body),
    });
    const s = await r.text();
    return { status: r.status, json: s ? JSON.parse(s) : null };
  };
  /** Asks for a URL as ana, with her as the owner unless said otherwise. */
  const ask = (body: Record<string, unknown>, token?: string, collection = "du_docs") =>
    call(
      "POST",
      `/api/collections/${collection}/records/upload-url`,
      { field: "file", name: "a.txt", size: 5, type: "text/plain", data: { owner: ana.id }, ...body },
      token,
    );
  /** Asks and sends the bytes; answers the ticket. */
  const send = async (bytes: Uint8Array<ArrayBuffer>, body: Record<string, unknown> = {}): Promise<string> => {
    const { json } = await ask({ size: bytes.length, ...body });
    const r = await fetch(json.url, { method: json.method, headers: json.headers, body: bytes });
    await r.body?.cancel();
    assertEquals(r.status, 200);
    return json.ticket;
  };
  const create = (body: Record<string, unknown>, token?: string) =>
    call("POST", "/api/collections/du_docs/records", { title: "t", owner: ana.id, ...body }, token);
  return { app, ana, bob, call, ask, send, create };
}

type Fake = ReturnType<typeof startFakeS3>;
const temporary = (s3: Fake) => [...s3.objects.keys()].filter((k) => k.startsWith(DIRECT_PREFIX));
const stored = (s3: Fake) => [...s3.objects.keys()].filter((k) => !k.startsWith(DIRECT_PREFIX));
async function until(ok: () => boolean): Promise<void> {
  for (let i = 0; i < 50 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
}

async function withS3(fn: (s3: Fake, t: Awaited<ReturnType<typeof setup>>) => Promise<void>): Promise<void> {
  const s3 = startFakeS3();
  const t = await setup(s3.config);
  try {
    await fn(s3, t);
  } finally {
    // Deletes after a commit or a rollback are not awaited: let the last ones end before the server goes.
    await new Promise((r) => setTimeout(r, 50));
    await t.app.terminate();
    await s3.close();
  }
}

Deno.test("direct upload: the file goes to S3 by the URL and into the record by the ticket", () =>
  withS3(async (s3, t) => {
    const asked = await t.ask({ size: PNG.length, name: "Foto Um.png", type: "text/plain" });
    assertEquals(asked.status, 200);
    assertEquals(Object.keys(asked.json).sort(), ["expires", "headers", "method", "ticket", "url"]);
    assertEquals([asked.json.method, asked.json.headers], ["PUT", { "content-type": "text/plain" }]);
    const put = await fetch(asked.json.url, { method: "PUT", headers: asked.json.headers, body: PNG });
    await put.body?.cancel();
    assertEquals([put.status, temporary(s3).length], [200, 1]);

    s3.requests.length = 0;
    const r = await t.create({ file: asked.json.ticket });
    assertEquals(r.status, 200);
    assert(/^foto_um_[a-z0-9]{10}\.png$/.test(r.json.file), r.json.file);
    // Hooks saw a File with the name and size of the upload.
    assertEquals(r.json.title, `t Foto Um.png ${PNG.length}`);
    // The type is the one of the bytes, not the one the client claimed.
    const o = s3.objects.get(`${r.json.collectionId}/${r.json.id}/${r.json.file}`)!;
    assertEquals([o.data, o.type], [PNG, "image/png"]);
    // The server read only the head of the object: one ranged GET, one copy.
    assertEquals(s3.requests.filter((q) => q.method === "GET").length, 1);
    await until(() => !temporary(s3).length);
    assertEquals(temporary(s3), []);

    // Used once: its object is gone.
    const again = await t.create({ file: asked.json.ticket });
    assertEquals([again.status, again.json.data.file.code], [400, "validation_missing_upload"]);
  }));

Deno.test("direct upload: an update takes tickets in JSON, multipart and the + modifier", () =>
  withS3(async (s3, t) => {
    const image = { field: "images", type: "image/png" };
    const rec = (await t.create({ images: [await t.send(PNG, { ...image, name: "a.png" })] })).json;
    assertEquals(rec.images.length, 1);
    const path = `/api/collections/du_docs/records/${rec.id}`;
    const ticket = await t.send(PNG, { ...image, name: "b.png", record: rec.id });
    const more = (await t.call("PATCH", path, { "images+": ticket })).json;
    assertEquals([more.images.length, more.images[0]], [2, rec.images[0]]);
    const f = new FormData();
    f.append("images+", await t.send(PNG, { ...image, name: "c.png" }));
    f.append("plain", new File(["oi"], "p.txt"));
    const last = (await t.call("PATCH", path, f)).json;
    assertEquals(last.images.length, 3);
    assertEquals(stored(s3).length, 4);
  }));

Deno.test("direct upload: the URL is refused as the write would be", () =>
  withS3(async (_s3, t) => {
    const codes = async (p: ReturnType<typeof t.ask>) => {
      const { status, json } = await p;
      return [status, json.data.code ?? Object.values(json.data as Record<string, { code: string }>)[0]?.code];
    };
    assertEquals(await codes(t.ask({}, undefined, "du_locked")), [403, undefined]);
    assertEquals(await codes(t.ask({}, "")), [400, undefined]);
    assertEquals(await codes(t.ask({}, t.bob.token)), [400, undefined]);
    assertEquals(await codes(t.ask({}, undefined, "du_none")), [404, undefined]);
    const rec = (await t.create({})).json;
    assertEquals(await codes(t.ask({ record: rec.id }, t.bob.token)), [404, undefined]);
    assertEquals((await t.ask({ record: rec.id })).status, 200);

    assertEquals(await codes(t.ask({ field: "" })), [400, "validation_required"]);
    assertEquals(await codes(t.ask({ field: "title" })), [400, "validation_in_invalid"]);
    assertEquals(await codes(t.ask({ field: "plain" })), [400, "direct_upload_disabled"]);
    assertEquals(await codes(t.ask({ size: 1001 })), [400, "validation_file_size_limit"]);
    assertEquals(await codes(t.ask({ size: -1 })), [400, "validation_invalid_value"]);
    assertEquals(await codes(t.ask({ size: null })), [400, "validation_required"]);
    assertEquals(await codes(t.ask({ name: "" })), [400, "validation_required"]);
    assertEquals(await codes(t.ask({ type: "text/plain\r\nx: y" })), [400, "validation_invalid_value"]);
    assertEquals(await codes(t.ask({ field: "images" })), [400, "validation_invalid_mime_type"]);
  }));

Deno.test("direct upload: with local storage the route answers a clear 400", async () => {
  const t = await setup();
  try {
    const r = await t.ask({});
    assertEquals([r.status, r.json.data.code], [400, "direct_upload_unavailable"]);
  } finally {
    await t.app.terminate();
  }
});

Deno.test("direct upload: a ticket serves only its caller and field, untouched and with the file sent", () =>
  withS3(async (s3, t) => {
    const refused = async (body: Record<string, unknown>, token?: string) => {
      const r = await t.create(body, token);
      assertEquals(r.status, 400);
      return Object.values(r.json.data as Record<string, { code: string }>)[0].code;
    };
    const ticket = await t.send(PNG, { name: "a.png" });
    const invalid = "validation_invalid_upload_ticket";
    assertEquals(await refused({ owner: t.bob.id, file: ticket }, t.bob.token), invalid);
    assertEquals(await refused({ images: [ticket] }), invalid);
    assertEquals(await refused({ file: ticket.replace(/.$/, (c) => (c === "A" ? "B" : "A")) }), invalid);
    assertEquals(await refused({ file: "upload:" }), invalid);
    // A field without the option knows no tickets: PB's answer for a name that was never uploaded.
    assertEquals(await refused({ plain: ticket }), "validation_invalid_file");
    const unsent = (await t.ask({})).json.ticket;
    assertEquals(await refused({ file: unsent }), "validation_missing_upload");
    // The bytes decide: a page announced as an image does not get into an image field.
    const lie = await t.send(text("<html></html>"), { field: "images", name: "a.png", type: "image/png" });
    assertEquals(await refused({ images: [lie] }), "validation_invalid_mime_type");
    assertEquals(stored(s3), []);
  }));

Deno.test("direct upload: a write that fails leaves no file, and its ticket still works", () =>
  withS3(async (s3, t) => {
    const ticket = await t.send(PNG, { name: "a.png" });
    assertEquals((await t.create({ title: "", file: ticket, images: ["nope.png"] })).status, 400);
    // The copy is made, then a later request of the batch fails and rolls it back.
    t.app.settings.batch.enabled = true;
    const url = "/api/collections/du_docs/records";
    const batch = await t.call("POST", "/api/batch", {
      requests: [
        { method: "POST", url, body: { title: "t", owner: t.ana.id, file: ticket } },
        { method: "POST", url, body: { title: "t", owner: t.bob.id } },
      ],
    });
    assertEquals(batch.status, 400);
    await until(() => !stored(s3).length);
    assertEquals([stored(s3).length, temporary(s3).length], [0, 1]);
    assertEquals((await t.create({ file: ticket })).status, 200);
    assertEquals(stored(s3).length, 1);
  }));

Deno.test("direct upload: an object replaced after it was checked is not copied", () =>
  withS3(async (s3, t) => {
    const ticket = await t.send(PNG, { name: "a.png" });
    const [key] = temporary(s3);
    s3.failWhen = (r) => {
      // Right after the server read the head, the client writes other bytes to the same key.
      if (r.method === "GET" && r.key === key) {
        queueMicrotask(() => s3.objects.set(key, { data: text("<html>"), type: "image/png", modified: new Date() }));
      }
      return undefined;
    };
    const error = console.error;
    console.error = () => {};
    const r = await t.create({ file: ticket }).finally(() => console.error = error);
    assertEquals([r.status, stored(s3)], [500, []]);
  }));

Deno.test("direct upload: the cleanup drops only what no ticket can name", () =>
  withS3(async (s3, t) => {
    await t.send(PNG, { name: "a.png" });
    assertEquals(await cleanDirectUploads(t.app.store.storage), 0);
    const old = new Date(Date.now() - 3 * 3_600_000);
    s3.objects.set(`${DIRECT_PREFIX}old`, { data: PNG, type: "", modified: old });
    s3.objects.set("c/r/old.png", { data: PNG, type: "", modified: old });
    await t.app.queue.runNow("__denobaseCleanup__");
    await t.app.queue.drain();
    assertEquals(s3.objects.has(`${DIRECT_PREFIX}old`), false);
    assertEquals([temporary(s3).length, stored(s3)], [1, ["c/r/old.png"]]);
    assertEquals(await cleanDirectUploads(new MemoryStorage()), 0);
  }));
