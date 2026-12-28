import { assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { MemoryStorage } from "../files/storage.ts";
import { sniffFormat } from "../files/image.ts";
import { photo, pngOf, twoTone } from "../files/testkit.ts";
import { dbWith, startFakeS3 } from "../testing/mod.ts";

const tf_fotos = defineCollection({
  slug: "tf_fotos",
  fields: [
    { name: "foto", type: "file", thumbs: ["50x50", "10x10"], thumbFormats: ["avif", "webp"] },
    { name: "comum", type: "file", thumbs: ["50x50"] },
  ],
  access: { read: () => true, create: () => true, update: () => true, delete: () => true },
});
registerCollections(tf_fotos);

const CHROME = "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";

async function setup(settings: Record<string, unknown> = {}) {
  const storage = new MemoryStorage();
  const app = createApp({ db: await dbWith([superusers, tf_fotos]), mailer: new MemoryMailer(), storage, settings });
  const upload = async (field: string, bytes = pngOf(photo(200, 100))) => {
    const f = new FormData();
    f.append(field, new File([bytes], "foto.png", { type: "image/png" }));
    return await (await app.http.request("/api/collections/tf_fotos/records", { method: "POST", body: f })).json();
  };
  const get = async (rec: { collectionId: string; id: string }, name: string, accept?: string, size = "50x50") => {
    const res = await app.http.request(`/api/files/${rec.collectionId}/${rec.id}/${name}?thumb=${size}`, {
      headers: accept ? { accept } : {},
    });
    return { res, type: res.headers.get("content-type"), bytes: new Uint8Array(await res.arrayBuffer()) };
  };
  return { app, storage, upload, get };
}

Deno.test("thumbFormats: Accept picks the format, each cached apart, with Vary: Accept", async () => {
  const t = await setup();
  try {
    const rec = await t.upload("foto");
    const dir = `${rec.collectionId}/${rec.id}/thumbs_${rec.foto}/`;
    for (
      const [accept, type, ext] of [
        [CHROME, "image/avif", ".avif"],
        ["image/webp,*/*", "image/webp", ".webp"],
        ["*/*", "image/png", ""],
        [undefined, "image/png", ""],
      ] as const
    ) {
      for (const again of [false, true]) {
        const r = await t.get(rec, rec.foto, accept);
        assertEquals([r.res.status, r.type, r.res.headers.get("vary")], [200, type, "Accept"], `${accept} ${again}`);
        assertEquals(r.res.headers.get("content-disposition"), `inline; filename="50x50_${rec.foto}${ext}"`);
        assertEquals(t.storage.files.get(`${dir}50x50_${rec.foto}${ext}`)?.data, r.bytes);
      }
    }
    assertEquals([...t.storage.files.keys()].filter((k) => k.startsWith(dir)).length, 3);

    // Every format goes with the record.
    await t.app.http.request(`/api/collections/tf_fotos/records/${rec.id}`, { method: "DELETE" });
    for (let i = 0; i < 50 && t.storage.files.size; i++) await new Promise((r) => setTimeout(r, 5));
    assertEquals(t.storage.files.size, 0);
  } finally {
    await t.app.terminate();
  }
});

Deno.test("thumbFormats: a field without them ignores Accept and sends no Vary", async () => {
  const t = await setup();
  try {
    const rec = await t.upload("comum");
    const plain = await t.get(rec, rec.comum);
    const chrome = await t.get(rec, rec.comum, CHROME);
    assertEquals([chrome.type, chrome.res.headers.get("vary")], ["image/png", null]);
    assertEquals(chrome.bytes, plain.bytes);
    // Each answer names its own trace.
    const headers = (r: Response) => [...r.headers].filter(([k]) => !/^trace|^x-trace/.test(k));
    assertEquals(headers(chrome.res), headers(plain.res));
  } finally {
    await t.app.terminate();
  }
});

Deno.test("thumbFormats: a format that is not smaller answers PB's thumb, encoded once", async () => {
  const t = await setup();
  try {
    const rec = await t.upload("foto", pngOf(twoTone(200, 100, "lr")));
    let puts = 0;
    const put = t.storage.put.bind(t.storage);
    t.storage.put = (key, body, meta) => (puts++, put(key, body, meta));
    for (let i = 0; i < 2; i++) {
      const r = await t.get(rec, rec.foto, CHROME, "10x10");
      assertEquals([r.type, sniffFormat(r.bytes), r.res.headers.get("vary")], ["image/png", "png", "Accept"]);
      assertEquals(r.res.headers.get("content-disposition"), `inline; filename="10x10_${rec.foto}"`);
    }
    assertEquals(puts, 1);
  } finally {
    await t.app.terminate();
  }
});

Deno.test("thumbFormats: replacing the file on S3 removes its thumbs in every format", async () => {
  const s3 = startFakeS3();
  const t = await setup({ s3: s3.config });
  try {
    const rec = await t.upload("foto");
    assertEquals((await t.get(rec, rec.foto, "image/webp")).type, "image/webp");
    await t.get(rec, rec.foto);
    const thumbs = () => [...s3.objects].filter(([k]) => k.includes("/thumbs_")).map(([, o]) => o.type).sort();
    assertEquals(thumbs(), ["image/png", "image/webp"]);
    const f = new FormData();
    f.append("foto", new File([pngOf(photo(40, 40))], "b.png", { type: "image/png" }));
    const r = await t.app.http.request(`/api/collections/tf_fotos/records/${rec.id}`, { method: "PATCH", body: f });
    assertEquals(r.status, 200);
    await r.body?.cancel();
    for (let i = 0; i < 50 && thumbs().length; i++) await new Promise((r) => setTimeout(r, 10));
    assertEquals(thumbs(), []);
  } finally {
    await t.app.terminate();
    await s3.close();
  }
});
