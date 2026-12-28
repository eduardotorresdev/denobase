import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { createApp } from "../../app.ts";
import { MemoryMailer } from "../../auth/mailer.ts";
import { defineCollection } from "../../core/define.ts";
import { tx } from "../../core/db.ts";
import { registerCollections } from "../../core/registry.ts";
import { superusers } from "../../core/superusers.ts";
import { LOCKED } from "../../core/types.ts";
import { dbWith, tokenFor } from "../../testing/mod.ts";
import { notifications } from "../collections.ts";
import {
  collections as notificationCollections,
  defineNotification,
  type DeviceInput,
  type NotificationMessage,
  notify,
  peopleCollections,
  type PeopleOptions,
  type Provider,
  type ProviderStatus,
  register,
  type SendResult,
} from "../index.ts";
import { SendOutcomeUnknown } from "../types.ts";
import { devicesOf } from "../push/devices.ts";
import type { Store } from "../../store/mod.ts";
import { devicesCollection, inboxCollection, personKey, preferencesCollection } from "./schema.ts";

Deno.env.set("BCRYPT_COST", "4");

const pn_users = defineCollection({
  slug: "pn_users",
  auth: { otp: { enabled: true, phoneField: "phone" } },
  fields: [{ name: "phone", type: "text" }, { name: "team", type: "text" }],
  indexes: [{ fields: ["phone"], unique: true, where: "phone != ''" }],
  access: { read: () => true },
});
/** Seen by the members of its team. */
const pn_orders = defineCollection({
  slug: "pn_orders",
  fields: [{ name: "title", type: "text" }, { name: "team", type: "text" }],
  access: { read: ({ user }) => user ? { team: { equals: String(user.record.team) } } : false },
});
registerCollections(...notificationCollections, ...peopleCollections, pn_users, pn_orders);

const approved = defineNotification({
  id: "order.approved",
  about: pn_orders,
  channels: ["inbox", "email", "whatsapp", "push"],
  required: ["inbox"],
  message: ({ record }) => ({ title: `Order ${record.title}`, body: "Approved <now>", url: `/orders/${record.id}` }),
});

type Reply = () => SendResult | Error;

/** A provider in memory; the push one keeps its devices as the real ones do. */
class Fake implements Provider {
  sent: NotificationMessage[] = [];
  reply: Reply = () => ({ externalId: "e" });
  state: ProviderStatus["state"] = "connected";
  readonly #devices;
  constructor(readonly id: string, readonly channels: readonly ["whatsapp"] | readonly ["push"], store: Store) {
    this.#devices = devicesOf(store, id);
  }
  addresses(user: Parameters<NonNullable<Provider["addresses"]>>[0]) {
    return this.#devices.of(user);
  }
  device(b: Record<string, unknown>): DeviceInput {
    return { token: String(b.token) };
  }
  clientConfig() {
    return { publicKey: "pk" };
  }
  send(msg: NotificationMessage): Promise<SendResult> {
    this.sent.push(msg);
    const r = this.reply();
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
  }
  status(): ProviderStatus {
    return { state: this.state };
  }
}

async function setup(over: Partial<PeopleOptions> = {}) {
  const cs = [superusers, ...notificationCollections, ...peopleCollections, pn_users, pn_orders];
  const mailer = new MemoryMailer();
  const app = createApp({ db: await dbWith(cs), mailer, collections: cs, adminUiDir: false });
  const wa = new Fake("wa", ["whatsapp"], app.store);
  const push = new Fake("push", ["push"], app.store);
  const n = await register(app, {
    providers: () => [wa, push],
    email: true,
    backoffMs: () => 0,
    people: { notifications: [approved], ...over },
  });
  for (const id of ["wa", "push", "email"]) await n.configure(id, { enabled: true });
  let count = 0;
  const user = (team: string, phone = "") =>
    app.store.collection(pn_users).create({
      email: `u${++count}@x.io`,
      password: "12345678",
      passwordConfirm: "12345678",
      team,
      phone,
    } as never);
  const order = await app.store.collection(pn_orders).create({ title: "42", team: "a" });
  const inbox = () => app.store.collection(inboxCollection).find();
  const as = async (u: { id: string }) => {
    const Authorization = await tokenFor(app.db, "pn_users", u as never);
    return async (method: string, path: string, body?: unknown) => {
      const r = await app.http.request(path, {
        method,
        headers: { Authorization, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await r.text();
      return { status: r.status, json: text ? JSON.parse(text) : null };
    };
  };
  return { app, n, mailer, wa, push, user, order, inbox, as, log: () => app.store.collection(notifications).find() };
}

Deno.test("defineNotification: refuses what nobody could receive", () => {
  const define = (over: Record<string, unknown>) => () =>
    defineNotification({ id: "x", about: pn_orders, channels: ["inbox"], message: () => ({}), ...over } as never);
  const about = (access: Record<string, unknown>) =>
    defineCollection({ slug: "pn_locked", fields: [{ name: "a", type: "text" }], access } as never);
  assertThrows(define({ about: about({}) }), Error, "no read rule");
  assertThrows(define({ about: about({ read: LOCKED }) }), Error, "no read rule");
  assertThrows(define({ required: ["email"] }), Error, "not one of its channels");
  assertThrows(define({ channels: ["sms"] }), Error, "unknown channel");
  assertThrows(define({ channels: [] }), Error, "needs a channel");
  assertThrows(define({ id: "a b" }), Error, "the id takes");
});

Deno.test("notify: tells by every channel, only those the view rule lets see the record", async () => {
  const t = await setup();
  const ana = await t.user("a", "5511999990000");
  const bia = await t.user("b", "5511888880000");
  await notify(t.app.store, approved, { record: t.order, to: [ana, bia, ana, { collection: "pn_users", id: "gone" }] });
  await t.app.queue.drain();
  const rows = await t.inbox();
  assertEquals(rows.map((r) => [r.person, r.title, r.body, r.url, r.about, r.record, r.read]), [
    [`pn_users:${ana.id}`, "Order 42", "Approved <now>", `/orders/${t.order.id}`, "pn_orders", t.order.id, false],
  ]);
  assertEquals(t.mailer.sent.map((m) => [m.to, m.subject]), [["u1@x.io", "Order 42"]]);
  assert(t.mailer.sent[0].html.includes("Approved &lt;now&gt;"));
  const link = new URL(`/orders/${t.order.id}`, t.app.settings.meta.appURL).href;
  assertEquals(t.wa.sent.map((m) => [m.to, m.text]), [["5511999990000", `*Order 42*\nApproved <now>\n${link}`]]);
  assertEquals(t.push.sent.length, 0); // no device
});

Deno.test("notify: a superuser sees everything, so is told", async () => {
  const t = await setup();
  const pw = { password: "12345678", passwordConfirm: "12345678" };
  const su = await t.app.store.collection(superusers).create({ email: "su@x.io", ...pw } as never);
  await notify(t.app.store, approved, { record: t.order, to: [su] });
  assertEquals((await t.inbox()).map((r) => r.person), [`_superusers:${su.id}`]);
});

Deno.test("notify: a rollback leaves nothing written and sends nothing", async () => {
  const t = await setup();
  const ana = await t.user("a");
  await assertRejects(
    () =>
      tx(t.app.db, async () => {
        await notify(t.app.store, approved, { record: t.order, to: [ana] });
        throw new Error("undo");
      }),
    Error,
    "undo",
  );
  await t.app.queue.drain();
  assertEquals([(await t.inbox()).length, (await t.log()).length, t.mailer.sent.length], [0, 0, 0]);
});

Deno.test("notify: the same key tells once; without one, each call is an event of its own", async () => {
  const t = await setup();
  const ana = await t.user("a");
  const once = { record: t.order, to: [ana], key: "approved:42" };
  await notify(t.app.store, approved, once);
  await notify(t.app.store, approved, once);
  await t.app.queue.drain();
  assertEquals([(await t.inbox()).length, t.mailer.sent.length], [1, 1]);
  await notify(t.app.store, approved, { record: t.order, to: [ana] });
  await notify(t.app.store, approved, { record: t.order, to: [ana] });
  await t.app.queue.drain();
  assertEquals([(await t.inbox()).length, t.mailer.sent.length], [3, 3]);
});

Deno.test("notify: a job that runs again repeats nothing", async () => {
  const t = await setup();
  const ana = await t.user("a");
  t.app.queue.define("pn_tell", async (ctx) => {
    await notify(ctx.store, approved, { record: t.order, to: [ana] });
    if (ctx.attempt === 1) throw new Error("again");
  });
  await t.app.queue.enqueue("pn_tell", {});
  await t.app.queue.drain();
  // Past the retry's backoff.
  await t.app.queue.drain({ now: Date.now() + 60_000 });
  assertEquals([(await t.inbox()).length, t.mailer.sent.length], [1, 1]);
});

Deno.test("notify: a job per 50 people, and more than one page of them", async () => {
  const t = await setup();
  const { passwordHash, tokenKey } = t.app.db.prepare(`SELECT passwordHash, tokenKey FROM pn_users WHERE id = ?`)
    .get((await t.user("a")).id) as Record<string, string>;
  // Straight to the table: 501 password hashes would be all this test does.
  const insert = t.app.db.prepare(
    `INSERT INTO pn_users (id, email, team, phone, passwordHash, tokenKey, created, updated)
     VALUES (?, ?, 'a', '', ?, ?, '2026-01-01 00:00:00.000Z', '2026-01-01 00:00:00.000Z')`,
  );
  const to = Array.from({ length: 501 }, (_, i) => ({ collection: "pn_users", id: `p${String(i).padStart(14, "0")}` }));
  for (const [i, p] of to.entries()) insert.run(p.id, `bulk${i}@x.io`, passwordHash, `${tokenKey}${i}`);
  let jobs = 0;
  const enqueue = t.app.queue.enqueue.bind(t.app.queue);
  t.app.queue.enqueue = ((...a: Parameters<typeof enqueue>) => {
    jobs++;
    return enqueue(...a);
  }) as typeof enqueue;
  await notify(t.app.store, approved, { record: t.order, to });
  await t.app.queue.drain();
  // 500 in ten jobs, then the last one alone.
  assertEquals([(await t.inbox()).length, t.mailer.sent.length, jobs], [501, 501, 11]);
});

Deno.test("notify: refuses a notification it was not given, and people of no auth collection", async () => {
  const t = await setup();
  const other = defineNotification({ ...approved, id: "other" });
  await assertRejects(() => notify(t.app.store, other, { record: t.order, to: [] }), Error, "is not in the");
  await assertRejects(
    () => notify(t.app.store, approved, { record: t.order, to: [{ collection: "pn_orders", id: "x" }] }),
    Error,
    "auth collection",
  );
});

Deno.test("delivery: what failed is tried again, what was sent is not", async () => {
  const t = await setup();
  const ana = await t.user("a", "5511999990000");
  const { app, n } = t;
  let down = true;
  t.wa.reply = () => down ? new Error("socket closed") : { externalId: "e" };
  const { deliver } = await import("./deliver.ts");
  const delivery = {
    event: "e1",
    content: { title: "T", body: "B" },
    people: [{ collection: "pn_users", id: ana.id, channels: ["email" as const, "whatsapp" as const] }],
  };
  assertEquals(await deliver(app, n, delivery), { failed: 1 });
  down = false;
  assertEquals(await deliver(app, n, delivery), { failed: 0 });
  assertEquals(await deliver(app, n, delivery), { failed: 0 });
  assertEquals([t.mailer.sent.length, t.wa.sent.length], [1, 2]);
});

Deno.test("delivery: waits for a provider that is away, not for one that is off, nor on an unknown outcome", async () => {
  const t = await setup();
  const ana = await t.user("a", "5511999990000");
  const { deliver } = await import("./deliver.ts");
  const run = (event: string) =>
    deliver(t.app, t.n, {
      event,
      content: { title: "T", body: "B" },
      people: [{ collection: "pn_users", id: ana.id, channels: ["whatsapp"] }],
    });
  t.wa.state = "disconnected";
  assertEquals(await run("e1"), { failed: 1 });
  t.wa.state = "connected";
  t.wa.reply = () => new SendOutcomeUnknown("timed out");
  assertEquals([await run("e2"), await run("e2"), t.wa.sent.length], [{ failed: 0 }, { failed: 0 }, 1]);
  await t.n.configure("wa", { enabled: false });
  assertEquals(await run("e3"), { failed: 0 });
});

Deno.test("inbox: each reads, marks and deletes only their own", async () => {
  const t = await setup();
  const [ana, bia] = [await t.user("a"), await t.user("a")];
  for (let i = 0; i < 3; i++) await notify(t.app.store, approved, { record: t.order, to: [ana, bia] });
  const [a, b] = [await t.as(ana), await t.as(bia)];
  const url = "/api/collections/_inbox/records";
  const mine = (await a("GET", `${url}?sort=-created`)).json.items as { id: string; person: string }[];
  assertEquals(mine.map((r) => r.person), Array(3).fill(personKey({ collection: "pn_users", id: ana.id })));
  assertEquals((await a("GET", "/api/notifications/inbox/unread")).json, { unread: 3 });

  // One by the records API, where only `read` can change.
  const one = await a("PATCH", `${url}/${mine[0].id}`, { read: true, title: "forged", person: "x" });
  assertEquals([one.status, one.json.read, one.json.title, one.json.person], [200, true, "Order 42", mine[0].person]);
  assertEquals((await b("PATCH", `${url}/${mine[1].id}`, { read: true })).status, 404);
  assertEquals((await b("DELETE", `${url}/${mine[1].id}`)).status, 404);
  assertEquals((await a("POST", url, { person: "x" })).status, 403);

  // Another's ids are passed over.
  assertEquals((await b("POST", "/api/notifications/inbox/read", { ids: [mine[1].id] })).status, 204);
  assertEquals((await a("GET", "/api/notifications/inbox/unread")).json, { unread: 2 });
  await a("POST", "/api/notifications/inbox/read", { ids: [mine[1].id] });
  assertEquals((await a("GET", "/api/notifications/inbox/unread")).json, { unread: 1 });
  await a("POST", "/api/notifications/inbox/read", {});
  assertEquals((await a("GET", "/api/notifications/inbox/unread")).json, { unread: 0 });
  assertEquals((await b("GET", "/api/notifications/inbox/unread")).json, { unread: 3 });
  assertEquals((await a("DELETE", `${url}/${mine[2].id}`)).status, 204);

  const guest = await t.app.http.request("/api/notifications/inbox/unread");
  assertEquals(guest.status, 401);
  await guest.body?.cancel();
});

Deno.test("inbox: a person's page and count read an index that starts by the person", async () => {
  const t = await setup();
  const plan = (sql: string) =>
    (t.app.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("p") as { detail: string }[]).map((r) => r.detail).join("; ");
  const page = plan(`SELECT * FROM _inbox WHERE person = ? ORDER BY created DESC LIMIT 30`);
  assert(/USING INDEX \S+ \(person=\?\)/.test(page) && !page.includes("TEMP B-TREE"), page);
  const unread = plan(`SELECT count(*) FROM _inbox WHERE person = ? AND read = 0`);
  assert(/\(person=\? AND read=\?\)/.test(unread), unread);
});

Deno.test("preferences: a person's word on one notification, then on all, else on; required stays on", async () => {
  const t = await setup();
  const ana = await t.user("a", "5511999990000");
  const a = await t.as(ana);
  const url = "/api/notifications/preferences";
  const set = (notification: string, channel: string, enabled: boolean) =>
    a("PATCH", url, { notification, channel, enabled });
  assertEquals((await set("*", "whatsapp", false)).status, 204);
  assertEquals((await set("*", "email", false)).status, 204);
  assertEquals((await set("order.approved", "email", false)).status, 204);
  assertEquals((await set("order.approved", "email", true)).status, 204);
  const refused = await set("order.approved", "inbox", false);
  assertEquals([refused.status, refused.json.data.code], [400, "notification_required"]);
  assertEquals((await set("nope", "email", false)).status, 400);
  assertEquals((await set("*", "sms", false)).status, 400);
  // "*" does not reach a required channel.
  await set("*", "inbox", false);
  assertEquals((await a("GET", url)).json, [{
    notification: "order.approved",
    channels: [
      { channel: "inbox", enabled: true, required: true },
      { channel: "email", enabled: true, required: false },
      { channel: "whatsapp", enabled: false, required: false },
      { channel: "push", enabled: true, required: false },
    ],
  }]);
  await notify(t.app.store, approved, { record: t.order, to: [ana] });
  await t.app.queue.drain();
  assertEquals([(await t.inbox()).length, t.mailer.sent.length, t.wa.sent.length], [1, 1, 0]);
});

Deno.test("devices: several per person, addressed by push, dropped when gone, moved with the browser", async () => {
  const t = await setup();
  const [ana, bia] = [await t.user("a"), await t.user("a")];
  const [a, b] = [await t.as(ana), await t.as(bia)];
  const url = "/api/notifications/devices";
  assertEquals((await a("GET", `${url}/config`)).json, { push: { publicKey: "pk" } });
  const add = (who: typeof a, token: string) => who("POST", url, { provider: "push", token, name: "phone" });
  const first = await add(a, "t1");
  assertEquals([first.status, Object.keys(first.json).sort()], [200, ["id", "name", "provider"]]);
  await add(a, "t2");
  assertEquals((await add(a, "t1")).json.id, first.json.id);
  assertEquals((await a("POST", url, { provider: "wa2", token: "x" })).status, 400);
  // The token itself is never answered.
  const listed = (await a("GET", "/api/collections/_devices/records")).json.items;
  assertEquals(listed.length, 2);
  assert(!("token" in listed[0]) && !("tokenHash" in listed[0]) && !("keys" in listed[0]));

  await notify(t.app.store, approved, { record: t.order, to: [ana] });
  await t.app.queue.drain();
  assertEquals(t.push.sent.length, 2);
  const [m] = t.push.sent;
  assertEquals([m.subject, m.text, typeof m.tag], ["Order 42", "Approved <now>", "string"]);
  assert(!JSON.stringify(await t.log()).includes('"t1"'));

  // Bia signs in on Ana's browser.
  assertEquals((await add(b, "t1")).json.id, first.json.id);
  assertEquals((await a("GET", "/api/collections/_devices/records")).json.items.length, 1);
  assertEquals((await a("DELETE", `/api/collections/_devices/records/${first.json.id}`)).status, 404);
  assertEquals((await b("DELETE", `/api/collections/_devices/records/${first.json.id}`)).status, 204);

  // Gone is final: the job does not fail for it.
  t.push.reply = () => ({ gone: true });
  await notify(t.app.store, approved, { record: t.order, to: [ana] });
  await t.app.queue.drain();
  assertEquals(t.push.sent.length, 3);
});

Deno.test("devices: past twenty the oldest goes", async () => {
  const t = await setup();
  const a = await t.as(await t.user("a"));
  for (let i = 0; i < 21; i++) await a("POST", "/api/notifications/devices", { provider: "push", token: `t${i}` });
  assertEquals(await t.app.store.collection(devicesCollection).count(), 20);
});

Deno.test("people: a deleted account leaves no inbox, preference or device", async () => {
  const t = await setup();
  const [ana, bia] = [await t.user("a"), await t.user("a")];
  for (const u of [ana, bia]) {
    const as = await t.as(u);
    await as("POST", "/api/notifications/devices", { provider: "push", token: u.id });
    await as("PATCH", "/api/notifications/preferences", { notification: "*", channel: "email", enabled: false });
  }
  await notify(t.app.store, approved, { record: t.order, to: [ana, bia] });
  await t.app.store.collection(pn_users).delete(ana.id);
  await t.app.queue.drain();
  for (const c of [inboxCollection, preferencesCollection, devicesCollection]) {
    const rows = await t.app.store.collection(c as typeof inboxCollection).find();
    assertEquals(rows.map((r) => r.person), [`pn_users:${bia.id}`], c.slug);
  }
});

Deno.test("register: one id, one notification", async () => {
  await assertRejects(() => setup({ notifications: [approved, approved] }), Error, "defined twice");
});

Deno.test("people: the consumer's own addresses and providers", async () => {
  const asked: string[] = [];
  const t = await setup({
    channels: { whatsapp: ["ghost", "wa"] },
    address: (user, channel) => {
      asked.push(`${user.collection} ${channel}`);
      return channel === "whatsapp" ? "551130000000" : undefined;
    },
  });
  await notify(t.app.store, approved, { record: t.order, to: [await t.user("a")] });
  await t.app.queue.drain();
  assertEquals([t.wa.sent.map((m) => m.to), t.mailer.sent.length], [["551130000000"], 0]);
  assertEquals(asked.sort(), ["pn_users email", "pn_users whatsapp"]);
});
