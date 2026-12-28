import { assert, assertEquals, assertNotEquals, assertRejects, assertThrows } from "@std/assert";
import { decodeBase64Url, encodeBase64Url } from "@std/encoding/base64url";
import { createApp } from "../../app.ts";
import { registerCollections } from "../../core/registry.ts";
import { superusers } from "../../core/superusers.ts";
import { ApiError } from "../../core/errors.ts";
import { dbWith } from "../../testing/mod.ts";
import { devicesCollection, peopleCollections } from "../people/schema.ts";
import { encryptPush, generateVapidKeys, toJwk, vapidHeader } from "./encrypt.ts";
import { FcmProvider, toFcmMessage } from "./fcm.ts";
import { payloadOf, WebPushProvider } from "./webpush.ts";

registerCollections(...peopleCollections);

const utf8 = (s: string) => new TextEncoder().encode(s);
const json = (part: string) => JSON.parse(new TextDecoder().decode(decodeBase64Url(part)));

/** RFC 8291, appendix A. */
const RFC = {
  text: "When I grow up, I want to be a watermelon",
  p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  server: {
    publicKey: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    privateKey: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  },
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8w" +
    "EqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

Deno.test("web push: the encryption gives the RFC's own example", async () => {
  const body = await encryptPush(utf8(RFC.text), RFC, { keys: RFC.server, salt: decodeBase64Url(RFC.salt) });
  assertEquals(encodeBase64Url(body), RFC.body);
  // Without the fixed values every message has its own key and salt.
  const again = await encryptPush(utf8(RFC.text), RFC);
  assertEquals(again.length, body.length);
  assertNotEquals(encodeBase64Url(again), encodeBase64Url(await encryptPush(utf8(RFC.text), RFC)));
});

Deno.test("web push: the VAPID header is an ES256 JWT for the endpoint's origin, signed by the key it names", async () => {
  const keys = await generateVapidKeys();
  const header = await vapidHeader("https://push.example.com/abc?x=1", keys, "mailto:a@x.io", 1_000_000);
  const [, token, k] = header.match(/^vapid t=(\S+), k=(\S+)$/)!;
  const [head, claims, sig] = token.split(".");
  assertEquals([json(head), k], [{ typ: "JWT", alg: "ES256" }, keys.publicKey]);
  assertEquals(json(claims), { aud: "https://push.example.com", exp: 1000 + 12 * 3600, sub: "mailto:a@x.io" });
  const { d: _d, ...pub } = toJwk(keys);
  const key = await crypto.subtle.importKey("jwk", pub, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const alg = { name: "ECDSA", hash: "SHA-256" };
  assert(await crypto.subtle.verify(alg, key, decodeBase64Url(sig), utf8(`${head}.${claims}`)));
});

async function setup() {
  const cs = [superusers, ...peopleCollections];
  const app = createApp({ db: await dbWith(cs), collections: cs, adminUiDir: false });
  const devices = app.store.collection(devicesCollection);
  const device = (provider: string, token: string, keys: unknown = null) =>
    devices.create({ person: "u:1", provider, token, tokenHash: token, keys } as never);
  return { app, devices, device };
}
const user = { id: "1", collection: "u", record: {} } as never;
const ENDPOINT = "https://push.example.com/secret-path";
const publicHost = () => Promise.resolve(["93.184.216.34"]);

/** A fetch that answers `reply` and keeps what it was asked. */
function stub(reply: (url: string) => Response | Promise<Response>) {
  const asked: { url: string; init: RequestInit }[] = [];
  const fetch = ((url: string, init: RequestInit) => {
    asked.push({ url: String(url), init });
    return Promise.resolve(reply(String(url)));
  }) as typeof globalThis.fetch;
  return { asked, fetch };
}

Deno.test("web push: registers only a public https endpoint with whole keys", async () => {
  const { app } = await setup();
  const vapid = { ...await generateVapidKeys(), subject: "mailto:a@x.io" };
  const keys = { p256dh: RFC.p256dh, auth: RFC.auth };
  const p = new WebPushProvider(app.store, { vapid, resolve: publicHost });
  assertEquals(await p.device({ endpoint: ENDPOINT, keys }), { token: ENDPOINT, keys });
  assertEquals(p.clientConfig(), { publicKey: vapid.publicKey });
  const inside = new WebPushProvider(app.store, { vapid, resolve: () => Promise.resolve(["10.0.0.5"]) });
  await assertRejects(() => inside.device({ endpoint: ENDPOINT, keys }), ApiError, "endpoint");
  for (const endpoint of ["http://push.example.com/a", "https://127.0.0.1/a", "https://push.example.com:8443/a", 1]) {
    await assertRejects(() => p.device({ endpoint, keys }), ApiError, "endpoint");
  }
  for (const bad of [undefined, { ...keys, auth: "x" }, { ...keys, p256dh: "AAAA" }]) {
    await assertRejects(() => p.device({ endpoint: ENDPOINT, keys: bad }), ApiError, "keys");
  }
  assertThrows(() => new WebPushProvider(app.store, { vapid: { ...vapid, publicKey: "AAAA" } }), Error, "P-256");
});

Deno.test("web push: posts the encrypted body, follows no redirect, and drops a device that is gone", async () => {
  const { app, devices, device } = await setup();
  const vapid = { ...await generateVapidKeys(), subject: "mailto:a@x.io" };
  let status = 201;
  const { asked, fetch } = stub(() => new Response(null, { status }));
  const p = new WebPushProvider(app.store, { vapid, fetch, resolve: publicHost });
  const d = await device("webpush", ENDPOINT, { p256dh: RFC.p256dh, auth: RFC.auth });
  await device("fcm", "other");
  assertEquals(await p.addresses(user), [d.id]);
  const msg = { provider: "webpush", to: d.id, subject: "T", text: "B" };
  assertEquals(await p.send(msg), {});
  const [{ url, init }] = asked;
  const headers = new Headers(init.headers);
  assertEquals([url, init.redirect, headers.get("content-encoding"), headers.get("ttl")], [
    ENDPOINT,
    "manual",
    "aes128gcm",
    "86400",
  ]);
  assert(headers.get("authorization")!.startsWith("vapid t="));
  assert(init.body instanceof Uint8Array);

  status = 302;
  await assertRejects(() => p.send(msg), Error, "web push: 302");
  status = 410;
  assertEquals(await p.send(msg), { gone: true });
  assertEquals((await devices.find()).map((r) => r.provider), ["fcm"]);
  assertEquals([await p.send(msg), asked.length], [{ gone: true }, 3]);
});

Deno.test("web push: the endpoint is checked again before each send and never quoted in an error", async () => {
  const { app, device } = await setup();
  const vapid = { ...await generateVapidKeys(), subject: "mailto:a@x.io" };
  const { asked, fetch } = stub(() => {
    throw new TypeError(`error sending request for url (${ENDPOINT})`);
  });
  const d = await device("webpush", ENDPOINT, { p256dh: RFC.p256dh, auth: RFC.auth });
  const msg = { provider: "webpush", to: d.id, text: "B" };
  let ip = "93.184.216.34";
  const p = new WebPushProvider(app.store, { vapid, fetch, resolve: () => Promise.resolve([ip]) });
  const err = await assertRejects(() => p.send(msg), Error, "no connection");
  assert(!err.message.includes("secret-path"));
  ip = "127.0.0.1";
  await assertRejects(() => p.send(msg), Error, "private address");
  assertEquals(asked.length, 1);
});

Deno.test("web push: a long body is shortened to what one message takes", () => {
  const msg = { provider: "webpush", to: "x", subject: "T", text: "ã".repeat(5000), url: "https://x.io/a", tag: "e" };
  const out = payloadOf(msg);
  assert(out.length <= 3900);
  const { body, ...rest } = JSON.parse(new TextDecoder().decode(out));
  assertEquals(rest, { title: "T", url: "https://x.io/a", tag: "e" });
  assert(body.length > 1000 && /^ã+$/.test(body));
  assertThrows(() => payloadOf({ ...msg, subject: "x".repeat(5000) }), Error, "too long");
});

async function account() {
  const alg = {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  };
  const pair = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const pem = `-----BEGIN PRIVATE KEY-----\n${der.toBase64()}\n-----END PRIVATE KEY-----\n`;
  return { pair, serviceAccount: { project_id: "proj", client_email: "bot@proj.iam", private_key: pem } };
}

Deno.test("fcm: buys one access token with a signed JWT and sends with it", async () => {
  const { app, device } = await setup();
  const { pair, serviceAccount } = await account();
  const { asked, fetch } = stub((url) =>
    url.includes("/token")
      ? Response.json({ access_token: "ya29", expires_in: 3599 })
      : Response.json({ name: "projects/proj/messages/1" })
  );
  const p = new FcmProvider(app.store, { serviceAccount, fetch });
  const d = await device("fcm", "tok");
  const msg = { provider: "fcm", to: d.id, subject: "T", text: "B", url: "https://x.io/a", tag: "e" };
  const sent = await Promise.all([p.send(msg), p.send(msg)]);
  assertEquals(sent, Array(2).fill({ externalId: "projects/proj/messages/1" }));
  assertEquals(asked.map((a) => a.url).sort(), [
    "https://fcm.googleapis.com/v1/projects/proj/messages:send",
    "https://fcm.googleapis.com/v1/projects/proj/messages:send",
    "https://oauth2.googleapis.com/token",
  ]);
  const form = new URLSearchParams(String(asked.find((a) => a.url.includes("/token"))!.init.body));
  const [head, claims, sig] = form.get("assertion")!.split(".");
  assertEquals([json(claims).iss, json(claims).aud], ["bot@proj.iam", "https://oauth2.googleapis.com/token"]);
  const signed = utf8(`${head}.${claims}`);
  assert(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, decodeBase64Url(sig), signed));
  const send = asked.find((a) => a.url.includes("messages:send"))!.init;
  assertEquals(new Headers(send.headers).get("authorization"), "Bearer ya29");
  assertEquals(JSON.parse(String(send.body)), { message: toFcmMessage(msg, "tok") });
});

Deno.test("fcm: drops an unregistered device; other errors never quote its token", async () => {
  const { app, devices, device } = await setup();
  const { serviceAccount } = await account();
  let answer = { status: 400, error: { status: "INVALID_ARGUMENT", message: "bad tok-1" } as Record<string, unknown> };
  const { asked, fetch } = stub((url) =>
    url.includes("/token")
      ? Response.json({ access_token: "ya29" })
      : Response.json({ error: answer.error }, { status: answer.status })
  );
  const p = new FcmProvider(app.store, { serviceAccount, fetch });
  const d = await device("fcm", "tok-1");
  const msg = { provider: "fcm", to: d.id, text: "B" };
  await assertRejects(() => p.send(msg), Error, "fcm: 400 INVALID_ARGUMENT bad ***");
  // A refused access token is not used again.
  answer = { status: 401, error: { status: "UNAUTHENTICATED" } };
  await assertRejects(() => p.send(msg), Error, "fcm: 401");
  answer = { status: 404, error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } };
  assertEquals(await p.send(msg), { gone: true });
  assertEquals([await devices.count(), asked.filter((a) => a.url.includes("/token")).length], [0, 2]);
  assertThrows(() => new FcmProvider(app.store, { serviceAccount: { ...serviceAccount, private_key: "" } }));
});

Deno.test("fcm: a token must be a string", async () => {
  const { app } = await setup();
  const p = new FcmProvider(app.store, await account());
  assertEquals(p.device({ token: "t" }), { token: "t" });
  assertThrows(() => p.device({ token: 1 }), ApiError, "token");
});
