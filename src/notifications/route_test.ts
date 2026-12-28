import { assert, assertEquals, assertRejects } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { dbWith } from "../testing/mod.ts";
import { notificationCollections, notifications } from "./collections.ts";
import { register } from "./index.ts";
import type { NotificationRecord } from "./registry.ts";
import type { RouteMessage, RouteSpec } from "./route.ts";
import {
  type NotificationMessage,
  type Provider,
  type ProviderStatus,
  SendOutcomeUnknown,
  type SendResult,
} from "./types.ts";

registerCollections(...notificationCollections);

/** A WhatsApp-like provider that does what `behave` says: undefined sends, an error is thrown. */
class Fake implements Provider {
  readonly channels = ["whatsapp"] as const;
  calls: NotificationMessage[] = [];
  state: ProviderStatus["state"] = "connected";
  constructor(
    readonly id: string,
    public behave: () => Error | undefined = () => undefined,
    readonly templates = false,
  ) {}
  send(msg: NotificationMessage): Promise<SendResult> {
    this.calls.push(msg);
    const err = this.behave();
    return err ? Promise.reject(err) : Promise.resolve({ externalId: `${this.id}-${this.calls.length}` });
  }
  status(): ProviderStatus {
    return { state: this.state };
  }
}

async function setup(spec: readonly string[] | RouteSpec, a = new Fake("a"), b = new Fake("b")) {
  const cs = [superusers, ...notificationCollections];
  const mailer = new MemoryMailer();
  const app = createApp({ db: await dbWith(cs), mailer, collections: cs, adminUiDir: false });
  const n = await register(app, {
    providers: () => [a, b],
    email: true,
    backoffMs: () => 0,
    routes: { login: spec },
  });
  for (const id of ["a", "b", "email"]) await n.configure(id, { enabled: true });
  const rows = () => app.store.collection(notifications).query().all() as unknown as Promise<NotificationRecord[]>;
  return { app, n, a, b, mailer, rows };
}

const lost = () => new SendOutcomeUnknown("timed out");
const down = () => new Error("socket closed");
const msg: RouteMessage = { to: { whatsapp: "5511999990000", email: "ana@x.io" }, text: "hi", subject: "Hi" };

Deno.test("route: the first provider that takes it sends it; the others are not asked", async () => {
  const t = await setup(["a", "b", "email"]);
  const r = await t.n.route("login", msg);
  assertEquals([r.outcome, r.provider, r.channel], ["sent", "a", "whatsapp"]);
  assertEquals([t.a.calls.length, t.b.calls.length, t.mailer.sent.length], [1, 0, 0]);
  assertEquals(r.tried, [{ provider: "a", outcome: "sent", id: r.notification!.id }]);
});

Deno.test("route: skips what is not registered, enabled, connected or addressed, and says why", async () => {
  const t = await setup(["ghost", "a", "b", "email"]);
  await t.n.configure("a", { enabled: false });
  t.b.state = "pairing";
  const r = await t.n.route("login", { ...msg, to: { whatsapp: "1" } });
  assertEquals(r.outcome, "failed");
  assertEquals(r.tried.map((x) => [x.provider, x.outcome, x.reason]), [
    ["ghost", "skipped", "not registered"],
    ["a", "skipped", "not enabled"],
    ["b", "skipped", "pairing"],
    ["email", "skipped", "no address"],
  ]);
  // Nothing was sent, so nothing was logged.
  assertEquals((await t.rows()).length, 0);
});

Deno.test("route: a failure gets one attempt and goes to the next", async () => {
  const t = await setup(["a", "b"], new Fake("a", down));
  const r = await t.n.route("login", msg);
  assertEquals([r.outcome, r.provider, t.a.calls.length, t.b.calls.length], ["sent", "b", 1, 1]);
  assertEquals(r.tried.map((x) => [x.outcome, x.reason]), [["failed", "socket closed"], ["sent", undefined]]);
});

Deno.test("route: an unknown outcome stops there and is told apart from a failure", async () => {
  const t = await setup(["a", "b"], new Fake("a", lost));
  const r = await t.n.route("login", msg);
  assertEquals([r.outcome, t.a.calls.length, t.b.calls.length], ["unknown", 1, 0]);
  const [row] = await t.rows();
  assertEquals([row.status, row.error], ["failed", "outcome unknown: timed out"]);
});

Deno.test("route: onUnknown next goes on, and still says unknown when nobody else sent it", async () => {
  const t = await setup({ providers: ["a", "b"], onUnknown: "next" }, new Fake("a", lost));
  assertEquals((await t.n.route("login", msg)).tried.map((x) => x.outcome), ["unknown", "sent"]);
  t.b.behave = down;
  assertEquals((await t.n.route("login", msg)).outcome, "unknown");
});

Deno.test("route: one address string goes only to the channels it fits", async () => {
  const t = await setup(["a", "email"]);
  const mail = await t.n.route("login", { to: "ana@x.io", text: "hi", subject: "Hi" });
  assertEquals([mail.provider, mail.tried[0].reason], ["email", "no address"]);
  assertEquals((await t.n.route("login", { to: "120363@g.us", text: "hi" })).provider, "a");
});

Deno.test("route: a message that does not fit a provider skips it", async () => {
  const t = await setup(["email", "a", "b"], new Fake("a"), new Fake("b", undefined, true));
  const r = await t.n.route("login", { to: msg.to, template: { name: "code", code: "1" } });
  assertEquals(r.tried.map((x) => [x.provider, x.outcome]), [["email", "skipped"], ["a", "skipped"], ["b", "sent"]]);
  // The log cannot rebuild a template, so retry refuses it.
  await t.app.store.collection(notifications).update(r.notification!.id, { status: "failed" } as never);
  await assertRejects(() => t.n.retry(r.notification!.id), Error, "not kept");
});

Deno.test("route: a purpose nobody named is an error", async () => {
  const t = await setup(["a"]);
  await assertRejects(() => t.n.route("update", msg), Error, `no route for "update"`);
});

Deno.test("route: a repeated call answers what the first one sent, whichever provider it was", async () => {
  const t = await setup(["a", "b"], new Fake("a", down));
  const first = await t.n.route("login", msg, { idem: "k" });
  t.a.behave = () => undefined;
  const again = await t.n.route("login", msg, { idem: "k" });
  assertEquals([again.outcome, again.notification!.id], ["sent", first.notification!.id]);
  assertEquals([t.a.calls.length, t.b.calls.length], [1, 1]);
});

Deno.test("route: a repeated call never sends again what may have gone out", async () => {
  const t = await setup(["a", "b"], new Fake("a", lost));
  await t.n.route("login", msg, { idem: "k" });
  t.a.behave = () => undefined;
  assertEquals((await t.n.route("login", msg, { idem: "k" })).outcome, "unknown");
  // Its serve died while it was sending.
  await t.app.store.collection(notifications).create({
    idem: "dead:a",
    provider: "a",
    channel: "whatsapp",
    to: "1",
    status: "queued",
    sender: "gone",
    sendUntil: Date.now() - 1,
  } as never);
  assertEquals((await t.n.route("login", msg, { idem: "dead" })).outcome, "unknown");
  assertEquals([t.a.calls.length, t.b.calls.length], [1, 0]);
});

Deno.test("send: an unknown outcome is not attempted again", async () => {
  const t = await setup(["a"], new Fake("a", lost));
  const row = await t.n.send({ provider: "a", to: "1", text: "x" });
  assertEquals([row.status, row.attempts, t.a.calls.length], ["failed", 1, 1]);
});

Deno.test("send: secrets never reach the log, neither in the text nor in an error", async () => {
  const t = await setup(["a", "email"], new Fake("a", () => new Error("cannot deliver 'code 12345678'")));
  const r = await t.n.route("login", { ...msg, text: "code 12345678", subject: "12345678", secrets: ["12345678"] });
  assertEquals([r.outcome, t.mailer.sent[0].subject], ["sent", "12345678"]);
  const rows = await t.rows();
  assertEquals(rows.map((x) => x.text), ["", ""]);
  assert(!JSON.stringify([rows, r]).includes("12345678"));
  assertEquals(r.tried[0].reason, "cannot deliver 'code ***'");
  await assertRejects(() => t.n.retry(r.tried[0].id!), Error, "not kept");
});
