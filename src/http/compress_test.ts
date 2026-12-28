import { assert, assertEquals } from "@std/assert";
import { gunzipSync } from "node:zlib";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import { acceptsGzip } from "./compress.ts";

const BIG = { items: Array.from({ length: 100 }, (_, i) => ({ id: `r${i}`, titulo: "título" })) };
const TEXT = JSON.stringify(BIG);
const LENGTH = String(new TextEncoder().encode(TEXT).length);
const GZIP = { "Accept-Encoding": "gzip, deflate, br" };
const JSON_HEADERS = { "Content-Type": "application/json" };
const enc = new TextEncoder();

/** An app with one route per kind of answer, and get() over them. */
function setup(compress?: boolean) {
  const app = createApp({ db: openDb(), adminUiDir: false, mcp: { enabled: false }, compress });
  const h = app.http;
  h.get("/t/big", (c) => c.json(BIG));
  h.get("/t/tagged", (c) => c.json(BIG, 200, { ETag: `"v1"`, "Content-Length": LENGTH, "Set-Cookie": "a=1" }));
  h.get("/t/small", (c) => c.json({ ok: true }));
  h.get("/t/text", (c) => c.text(TEXT));
  h.get("/t/huge", (c) => c.json({ v: "x".repeat(400_000) }));
  h.get("/t/token", (c) => c.json({ ...BIG, session: "eyJhbGciOiJIUzI1NiJ9.eyJpZCI6IjEifQ.c2ln" }));
  h.get("/t/encoded", () => new Response(TEXT, { headers: { ...JSON_HEADERS, "Content-Encoding": "br" } }));
  h.get("/t/ranged", () => new Response(TEXT, { headers: { ...JSON_HEADERS, "Accept-Ranges": "bytes" } }));
  h.get("/t/as-is", (c) => c.json(BIG, 200, { "Cache-Control": "no-cache, no-transform" }));
  h.get("/api/files/x/y/z.json", (c) => c.json(BIG));
  h.get("/api/collections/users/auth-with-custom", (c) => c.json(BIG));
  h.get("/oauth/custom", (c) => c.json(BIG));
  return {
    app,
    get: async (path: string, headers: Record<string, string> = GZIP, method = "GET") =>
      await app.fetch(new Request(`http://localhost${path}`, { method, headers })),
  };
}

const bytes = async (r: Response) => new Uint8Array(await r.arrayBuffer());
const varies = (r: Response) => /accept-encoding/i.test(r.headers.get("Vary") ?? "");

Deno.test("Accept-Encoding: gzip by its q-values", () => {
  for (const h of ["gzip", "GZIP", "br, gzip;q=0.5", "x-gzip", "*", "br;q=1.0, *;q=0.1", "identity;q=0.5, gzip"]) {
    assert(acceptsGzip(h), h);
  }
  for (
    const h of [undefined, "", "br", "identity", "gzip;q=0", "gzip; q=0.000", "*;q=0", "gzip;q=0, *", "gzip;q=x"]
  ) assert(!acceptsGzip(h), String(h));
  assert(!acceptsGzip("gzip;q=0.2, identity;q=0.8"));
});

Deno.test("a JSON answer of 1 KB or more is gzipped, byte for byte the same inside", async () => {
  const t = setup();
  const r = await t.get("/t/big");
  assertEquals(r.headers.get("Content-Encoding"), "gzip");
  assert(varies(r));
  const body = await bytes(r);
  assert(body.length < TEXT.length / 3);
  assertEquals(gunzipSync(body).toString(), TEXT);
  // Past ASYNC_BYTES the work runs off the event loop; the answer is the same.
  const huge = await t.get("/t/huge");
  assertEquals(JSON.parse(gunzipSync(await bytes(huge)).toString()).v.length, 400_000);
  await t.app.terminate();
});

Deno.test("the ETag turns weak and the plain Content-Length goes; the other headers stay", async () => {
  const t = setup();
  const r = await t.get("/t/tagged");
  assertEquals(r.headers.get("Content-Encoding"), "gzip");
  assertEquals(r.headers.get("ETag"), `W/"v1"`);
  assert(r.headers.get("Content-Length") !== LENGTH);
  assertEquals(r.headers.getSetCookie(), ["a=1"]);
  await r.body?.cancel();
  const plain = await t.get("/t/tagged", {});
  assertEquals(plain.headers.get("ETag"), `"v1"`);
  assertEquals(plain.headers.get("Content-Length"), LENGTH);
  assertEquals(await plain.text(), TEXT);
  await t.app.terminate();
});

Deno.test("a client that does not take gzip, and a HEAD, get the plain answer with Vary", async () => {
  const t = setup();
  const answers = [await t.get("/t/big", {}), await t.get("/t/big", { "Accept-Encoding": "gzip;q=0" })];
  for (const r of answers) {
    assertEquals(r.headers.get("Content-Encoding"), null);
    assert(varies(r));
    assertEquals(await r.text(), TEXT);
  }
  const head = await t.get("/t/big", GZIP, "HEAD");
  assertEquals([head.status, head.headers.get("Content-Encoding"), varies(head)], [200, null, true]);
  await t.app.terminate();
});

Deno.test("small, non-JSON, encoded, file and token answers go out as they are", async () => {
  const t = setup();
  const paths = [
    "/t/small",
    "/t/text",
    "/t/token",
    "/t/ranged",
    "/t/as-is",
    "/api/files/x/y/z.json",
    "/api/collections/users/auth-with-custom",
    "/oauth/custom",
  ];
  for (const path of paths) {
    const r = await t.get(path);
    assertEquals([r.status, r.headers.get("Content-Encoding")], [200, null], path);
    assertEquals((await r.text()).startsWith("{"), true, path);
  }
  const encoded = await t.get("/t/encoded");
  assertEquals(encoded.headers.get("Content-Encoding"), "br");
  assertEquals(await encoded.text(), TEXT);
  await t.app.terminate();
});

Deno.test("a JSON stream goes out as it is produced, never held back", async () => {
  const t = setup();
  const gate = Promise.withResolvers<void>();
  let canceled = false;
  t.app.http.get("/t/live", () => {
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        ctrl.enqueue(enc.encode("[1,"));
        await gate.promise;
        ctrl.enqueue(enc.encode("2]"));
        ctrl.close();
      },
    });
    return new Response(body, { headers: JSON_HEADERS });
  });
  t.app.http.get("/t/endless", () => {
    const body = new ReadableStream<Uint8Array>({
      pull: (ctrl) => ctrl.enqueue(enc.encode("1,")),
      cancel: () => void (canceled = true),
    });
    return new Response(body, { headers: JSON_HEADERS });
  });
  const r = await t.get("/t/live");
  assertEquals(r.headers.get("Content-Encoding"), null);
  const reader = r.body!.getReader();
  assertEquals(new TextDecoder().decode((await reader.read()).value), "[1,");
  gate.resolve();
  assertEquals(new TextDecoder().decode((await reader.read()).value), "2]");
  assert((await reader.read()).done);
  const endless = await t.get("/t/endless");
  await endless.body!.cancel();
  assert(canceled);
  await t.app.terminate();
});

Deno.test("compress: false leaves every answer alone", async () => {
  const t = setup(false);
  const r = await t.get("/t/big");
  assertEquals([r.headers.get("Content-Encoding"), varies(r)], [null, false]);
  assertEquals(await r.text(), TEXT);
  await t.app.terminate();
});
