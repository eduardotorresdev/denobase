import { assert, assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { ensureOtpTable, setCodeSender } from "../auth/otp.ts";
import { defineCollection } from "../core/define.ts";
import { openDb } from "../core/db.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { dbWith } from "../testing/mod.ts";
import { notificationCollections, notifications } from "./collections.ts";
import { register, type RegisterNotificationsOptions } from "./index.ts";
import { type NotificationMessage, type Provider, type ProviderStatus, SendOutcomeUnknown } from "./types.ts";

Deno.env.set("BCRYPT_COST", "4");

const po_users = defineCollection({
  slug: "po_users",
  auth: { otp: { enabled: true, phoneField: "phone" } },
  fields: [{ name: "phone", type: "text" }],
  indexes: [{ fields: ["phone"], unique: true, where: "phone != ''" }],
  access: { read: () => true },
});
/** The same account shape without opting in. */
const po_plain = defineCollection({
  slug: "po_plain",
  auth: { otp: { enabled: true } },
  fields: [{ name: "phone", type: "text", unique: true }],
  access: { read: () => true },
});
registerCollections(...notificationCollections, po_users, po_plain);

class Phone implements Provider {
  readonly id = "wa";
  readonly channels = ["whatsapp"] as const;
  sent: NotificationMessage[] = [];
  fail: Error | undefined;
  send(msg: NotificationMessage) {
    this.sent.push(msg);
    return this.fail ? Promise.reject(this.fail) : Promise.resolve({ externalId: "e" });
  }
  status(): ProviderStatus {
    return { state: "connected" };
  }
}

const settle = () => new Promise((r) => setTimeout(r, 20));

async function setup(opts: RegisterNotificationsOptions = { routes: { login: ["wa", "email"] } }) {
  const cs = [superusers, ...notificationCollections, po_users, po_plain];
  const mailer = new MemoryMailer();
  const app = createApp({ db: await dbWith(cs), mailer, collections: cs, adminUiDir: false });
  const wa = new Phone();
  const n = await register(app, { providers: () => [wa], email: true, backoffMs: () => 0, ...opts });
  for (const id of ["wa", "email"]) await n.configure(id, { enabled: true });
  const pw = { password: "12345678", passwordConfirm: "12345678" };
  for (const c of [po_users, po_plain]) {
    await app.store.collection(c).create({ email: "ana@x.io", phone: "5511999990000", ...pw } as never);
  }
  const post = async (path: string, body: unknown, col = "po_users") => {
    const r = await app.http.request(`/api/collections/${col}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };
  const otps = () => app.db.prepare(`SELECT id, sentTo FROM _otps`).all() as { id: string; sentTo: string }[];
  const ask = async (body: unknown) => {
    const r = await post("request-otp", body);
    await settle();
    return r;
  };
  return { app, n, wa, mailer, post, ask, otps };
}
const codeOf = (m: NotificationMessage) => m.secrets![0];

Deno.test("phone otp: the code goes to the phone, logs in and does not verify the e-mail", async () => {
  const t = await setup();
  const { status, json } = await t.ask({ phone: "+55 (11) 99999-0000" });
  assertEquals([status, Object.keys(json)], [200, ["otpId"]]);
  const [msg] = t.wa.sent;
  assertEquals([msg.to, msg.template], ["5511999990000", { name: "login_code", code: codeOf(msg) }]);
  assert(msg.text!.includes(codeOf(msg)));
  const auth = await t.post("auth-with-otp", { otpId: json.otpId, password: codeOf(msg) });
  assertEquals([auth.status, auth.json.record.email, auth.json.record.verified], [200, "ana@x.io", false]);
  assertEquals((await t.post("auth-with-otp", { otpId: json.otpId, password: codeOf(msg) })).status, 400);
});

Deno.test("phone otp: the code is nowhere in the database or the logs", async () => {
  const t = await setup();
  const { json } = await t.ask({ phone: "5511999990000" });
  const code = codeOf(t.wa.sent[0]);
  const log = await t.app.store.collection(notifications).query().all();
  const all = JSON.stringify([log, t.app.db.prepare(`SELECT * FROM _otps`).all(), t.app.logs.list({}).items]);
  assert(!all.includes(code));
  assertEquals([log[0].text, log[0].status, t.otps()], ["", "sent", [{ id: json.otpId, sentTo: "5511999990000" }]]);
});

Deno.test("phone otp: an unknown phone gets the same answer and no message", async () => {
  const t = await setup();
  const known = await t.ask({ phone: "5511999990000" });
  const unknown = await t.ask({ phone: "5511888880000" });
  const blank = await t.ask({ phone: "()" });
  assertEquals([unknown.status, blank.status], [200, 200]);
  assertEquals(Object.keys(unknown.json), Object.keys(known.json));
  assertEquals(unknown.json.otpId.length, known.json.otpId.length);
  assertEquals([t.wa.sent.length, t.otps().length], [1, 1]);
});

Deno.test("phone otp: falling back to the e-mail verifies it, as the code proves that mailbox", async () => {
  const t = await setup();
  t.wa.fail = new Error("not connected");
  const { json } = await t.ask({ phone: "5511999990000" });
  assertEquals(t.mailer.sent.map((m) => m.to), ["ana@x.io"]);
  const auth = await t.post("auth-with-otp", { otpId: json.otpId, password: codeOf(t.wa.sent[0]) });
  assertEquals([auth.status, auth.json.record.verified], [200, true]);
});

Deno.test("phone otp: a failed route deletes the code and is logged; an unknown outcome keeps it", async () => {
  const t = await setup({ routes: { login: ["wa"] } });
  t.wa.fail = new Error("not connected");
  assertEquals((await t.ask({ phone: "5511999990000" })).status, 200);
  assertEquals(t.otps(), []);
  t.wa.fail = new SendOutcomeUnknown("timed out");
  const { json } = await t.ask({ phone: "5511999990000" });
  assertEquals(t.otps(), [{ id: json.otpId, sentTo: "" }]);
  assertEquals(
    t.app.logs.list({}).items.filter((l) => l.message === "Failed to send OTP to a phone").length,
    2,
  );
  const auth = await t.post("auth-with-otp", { otpId: json.otpId, password: codeOf(t.wa.sent[1]) });
  assertEquals([auth.status, auth.json.record.verified], [200, false]);
});

Deno.test("phone otp: past ten live codes the last one is answered and nothing more is sent", async () => {
  const t = await setup();
  const ids: string[] = [];
  for (let i = 0; i < 12; i++) ids.push((await t.ask({ phone: "5511999990000" })).json.otpId);
  assertEquals([t.wa.sent.length, ids[10], ids[11]], [10, ids[9], ids[9]]);
  assertNotEquals(ids[8], ids[9]);
});

Deno.test("phone otp: a collection that did not opt in reads the body as PB does", async () => {
  const t = await setup();
  const r = await t.post("request-otp", { phone: "5511999990000" }, "po_plain");
  assertEquals([r.status, r.json.data.email.code], [400, "validation_required"]);
  assertEquals(t.wa.sent.length, 0);
});

Deno.test("phone otp: an e-mail in the body still goes by e-mail, through the mailer", async () => {
  const t = await setup();
  const { json } = await t.ask({ email: "ana@x.io", phone: "5511999990000" });
  assertEquals([t.wa.sent.length, t.mailer.sent.length], [0, 1]);
  const code = t.mailer.sent[0].html.match(/<strong>(\d{8})<\/strong>/)![1];
  assertEquals((await t.post("auth-with-otp", { otpId: json.otpId, password: code })).json.record.verified, true);
});

Deno.test("phone otp: the consumer's own message and sender", async () => {
  const t = await setup({
    routes: { login: ["wa"] },
    loginCode: ({ code }) => ({ text: `Código: ${code}`, template: { name: "codigo", language: "pt_BR", code } }),
  });
  await t.ask({ phone: "5511999990000" });
  const [msg] = t.wa.sent;
  assertEquals([msg.text, msg.template?.name], [`Código: ${codeOf(msg)}`, "codigo"]);
  const sms: string[] = [];
  setCodeSender(t.app.db, ({ phone, code }) => {
    sms.push(`${phone} ${code}`);
    return Promise.resolve({ sentTo: phone });
  });
  await t.ask({ phone: "5511999990000" });
  assertEquals([sms.length, t.wa.sent.length], [1, 1]);
});

Deno.test("phone otp: with nobody to deliver it the answer is the same for every phone", async () => {
  const cs = [superusers, po_users];
  const app = createApp({ db: await dbWith(cs), mailer: new MemoryMailer(), collections: cs, adminUiDir: false });
  const r = await app.http.request("/api/collections/po_users/request-otp", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ phone: "1" }),
  });
  assertEquals([r.status, (await r.json()).message], [
    400,
    "The collection is not configured to allow OTP authentication.",
  ]);
});

Deno.test("phone otp: phoneField must be a text under a unique index of its own", () => {
  const define = (over: Record<string, unknown>) => () =>
    defineCollection({
      slug: "po_bad",
      auth: { otp: { enabled: true, phoneField: "phone" } },
      fields: [{ name: "phone", type: "text" }, { name: "org", type: "text" }],
      ...over,
    } as never);
  assertThrows(define({}), Error, "unique index");
  assertThrows(define({ fields: [] }), Error, "stored text field");
  assertThrows(define({ indexes: [{ fields: ["phone", "org"], unique: true }] }), Error, "unique index");
  assertThrows(define({ indexes: [{ fields: ["phone"], unique: true, where: "org = 'a'" }] }), Error, "unique index");
  define({ indexes: [{ fields: ["phone"], unique: true, where: `"phone" IS NOT NULL` }] })();
});

Deno.test("phone otp: a table from before sentTo gains it, and its codes still verify the e-mail", () => {
  const db = openDb();
  db.exec(`CREATE TABLE _otps (id TEXT PRIMARY KEY, collection TEXT NOT NULL, recordId TEXT NOT NULL,
    codeHash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, expires INTEGER NOT NULL, created TEXT NOT NULL)`);
  db.exec(`INSERT INTO _otps (id, collection, recordId, codeHash, expires, created) VALUES ('o', 'c', 'r', '', 1, '')`);
  ensureOtpTable(db);
  ensureOtpTable(db);
  assertEquals(db.prepare(`SELECT id, sentTo FROM _otps`).all().map((r) => ({ ...r })), [{ id: "o", sentTo: null }]);
});
