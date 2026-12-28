import { assert, assertEquals, assertRejects } from "@std/assert";
import { encodeHex } from "@std/encoding/hex";
import { createApp } from "../../app.ts";
import { registerCollections } from "../../core/registry.ts";
import { superusers } from "../../core/superusers.ts";
import { dbWith, tokenFor } from "../../testing/mod.ts";
import { notificationCollections, notifications } from "../collections.ts";
import { register } from "../index.ts";
import { type NotificationMessage, SendOutcomeUnknown } from "../types.ts";
import { type MetaWhatsAppOptions, MetaWhatsAppProvider, toCloudMessage, WHATSAPP_META } from "./meta.ts";

Deno.env.set("BCRYPT_COST", "4");
registerCollections(...notificationCollections);

const TOKEN = "EAAGsecret";

interface Asked {
  path: string;
  auth: string | null;
  body: Record<string, unknown>;
}

/** A local Graph API that answers `reply`; stop it with `await using`. */
function graph(reply: () => Response | Promise<Response>) {
  const asked: Asked[] = [];
  const server = Deno.serve({ port: 0, hostname: "127.0.0.1", onListen: () => {} }, async (req) => {
    asked.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization"), body: await req.json() });
    return await reply();
  });
  const provider = (opts: Partial<MetaWhatsAppOptions> = {}) =>
    new MetaWhatsAppProvider({
      token: TOKEN,
      phoneNumberId: "1055",
      baseURL: `http://127.0.0.1:${server.addr.port}`,
      ...opts,
    });
  return { asked, provider, [Symbol.asyncDispose]: () => server.shutdown() };
}

const ok = () => Response.json({ messaging_product: "whatsapp", messages: [{ id: "wamid.1" }] });
const text: NotificationMessage = { provider: WHATSAPP_META, to: "+55 (11) 99999-0000", text: "hi" };

Deno.test("meta: a text goes to the sender's messages endpoint of the configured version", async () => {
  await using g = graph(ok);
  assertEquals(await g.provider({ version: "v31.0" }).send(text), { externalId: "wamid.1" });
  assertEquals(g.asked, [{
    path: "/v31.0/1055/messages",
    auth: `Bearer ${TOKEN}`,
    body: {
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "5511999990000",
      type: "text",
      text: { body: "hi", preview_url: false },
    },
  }]);
});

Deno.test("meta: an authentication template carries the code in the body and in the button", () => {
  const body = toCloudMessage({ ...text, template: { name: "login_code", language: "pt_BR", code: "123" } }, "en_US");
  assertEquals([body.type, body.text], ["template", undefined]);
  assertEquals(body.template, {
    name: "login_code",
    language: { code: "pt_BR" },
    components: [
      { type: "body", parameters: [{ type: "text", text: "123" }] },
      { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "123" }] },
    ],
  });
  const plain = toCloudMessage({ ...text, template: { name: "order_ready", body: ["Ana", "42"] } }, "en_US");
  assertEquals(plain.template, {
    name: "order_ready",
    language: { code: "en_US" },
    components: [{ type: "body", parameters: [{ type: "text", text: "Ana" }, { type: "text", text: "42" }] }],
  });
});

Deno.test("meta: refuses media, groups and an empty message", async () => {
  await using g = graph(ok);
  const p = g.provider();
  await assertRejects(() => p.send({ ...text, media: { kind: "image", url: "https://x.io/a.png" } }), Error, "media");
  await assertRejects(() => p.send({ ...text, to: "1203@g.us" }), Error, "phone number");
  await assertRejects(() => p.send({ ...text, text: "" }), Error, "text or a template");
  assertEquals(g.asked.length, 0);
});

Deno.test("meta: an error answer is a failure that names Meta's code and never the token", async () => {
  await using g = graph(() =>
    Response.json({ error: { message: `Malformed access token ${TOKEN}`, code: 190 } }, { status: 401 })
  );
  const err = await assertRejects(() => g.provider().send(text), Error, "401 (190) Malformed access token ***");
  assert(!(err instanceof SendOutcomeUnknown));
});

Deno.test("meta: no answer, a gateway error or an answer without a message id is an unknown outcome", async () => {
  let reply: () => Response | Promise<Response> = () => new Promise(() => {});
  let release = () => {};
  reply = () => new Promise<Response>((r) => (release = () => r(ok())));
  await using g = graph(() => reply());
  await assertRejects(() => g.provider({ timeoutMs: 100 }).send(text), SendOutcomeUnknown);
  release();
  reply = () => new Response("<h1>Bad gateway</h1>", { status: 502 });
  await assertRejects(() => g.provider().send(text), SendOutcomeUnknown, "502");
  reply = () => Response.json({});
  await assertRejects(() => g.provider().send(text), SendOutcomeUnknown, "200");
});

Deno.test("meta: a connection that never opened is a plain failure", async () => {
  const free = Deno.listen({ port: 0, hostname: "127.0.0.1" });
  const { port } = free.addr;
  free.close();
  const p = new MetaWhatsAppProvider({ token: TOKEN, phoneNumberId: "1", baseURL: `http://127.0.0.1:${port}` });
  const err = await assertRejects(() => p.send(text), Error, "Connect");
  assert(!(err instanceof SendOutcomeUnknown));
});

Deno.test("meta: connected once it has a token and a sender", () => {
  assertEquals(new MetaWhatsAppProvider({ token: TOKEN, phoneNumberId: "1" }).status().state, "connected");
  assertEquals(new MetaWhatsAppProvider({ token: () => "", phoneNumberId: "1" }).status().state, "disconnected");
});

Deno.test("meta: the admin's answers never hold the token, and signed receipts move the log forward", async () => {
  await using g = graph(ok);
  const cs = [superusers, ...notificationCollections];
  const app = createApp({ db: await dbWith(cs), collections: cs, adminUiDir: false });
  const webhook = { appSecret: "app-secret", verifyToken: "verify" };
  const n = await register(app, { providers: () => [g.provider({ webhook })] });
  await n.configure(WHATSAPP_META, { enabled: true });
  const row = await n.send(text);
  assertEquals([row.status, row.externalId], ["sent", "wamid.1"]);

  const pw = { password: "12345678", passwordConfirm: "12345678" };
  const su = await app.store.collection(superusers).create({ email: "su@x.io", ...pw } as never);
  const Authorization = await tokenFor(app.db, "_superusers", su);
  for (const path of ["/api/notifications/providers", "/api/notifications", "/api/settings"]) {
    const r = await app.http.request(path, { headers: { Authorization } });
    assertEquals(r.status, 200);
    assert(!(await r.text()).includes(TOKEN), path);
  }

  const url = "/api/notifications/whatsapp/meta/webhook";
  const check = (token: string) =>
    app.http.request(`${url}?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=77`);
  assertEquals(await (await check("verify")).text(), "77");
  const refused = await check("other");
  assertEquals(refused.status, 403);
  await refused.body?.cancel();

  const body = JSON.stringify({
    entry: [{ changes: [{ value: { statuses: [{ id: "wamid.1", status: "read" }, { id: "x", status: "odd" }] } }] }],
  });
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode("app-secret"),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = encodeHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))));
  const post = async (signature: string) =>
    (await app.http.request(url, { method: "POST", body, headers: { "x-hub-signature-256": signature } })).status;
  const status = async () => (await app.store.collection(notifications).get(row.id)).status;
  assertEquals([await post(`sha256=${"0".repeat(64)}`), await post(""), await status()], [401, 401, "sent"]);
  assertEquals([await post(`sha256=${mac}`), await status()], [200, "read"]);
  await app.terminate();
});
