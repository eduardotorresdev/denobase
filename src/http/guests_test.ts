import { assert, assertEquals, assertNotEquals, assertThrows } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { requestOtp } from "../auth/otp.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { LOCKED } from "../core/types.ts";
import { dbWith } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");

const all = () => true;
const gu_users = defineCollection({
  slug: "gu_users",
  auth: { guest: true, otp: { enabled: true } },
  fields: [{ name: "nome", type: "text" }, { name: "origem", type: "text" }],
  access: {
    read: ({ user }) => (user ? { id: { equals: user.id } } : false),
    create: ({ data }) => data?.nome !== "banned",
    update: ({ user, id }) => user?.id === id && user?.record.nome !== "frozen",
  },
  hooks: { beforeChange: [({ data, operation }) => ({ ...data, origem: operation })] },
});
const gu_few = defineCollection({
  slug: "gu_few",
  auth: { guest: { maxPerHour: 2 } },
  fields: [],
  access: { create: all },
});
const gu_locked = defineCollection({
  slug: "gu_locked",
  auth: { guest: true },
  fields: [],
  access: { create: LOCKED },
});
const gu_plain = defineCollection({ slug: "gu_plain", auth: true, fields: [], access: { create: all } });
const cols = [superusers, gu_users, gu_few, gu_locked, gu_plain];
registerCollections(gu_users, gu_few, gu_locked, gu_plain);

const PW = "12345678";
const ANA = { email: "ana@x.io", password: PW, passwordConfirm: PW };

async function setup() {
  const db = await dbWith(cols);
  const mailer = new MemoryMailer();
  const app = createApp({ db, mailer });
  const call = async (path: string, o: { body?: unknown; token?: string; ip?: string; method?: string } = {}) => {
    const r = await app.http.request(`/api/collections/${path}`, {
      method: o.method ?? "POST",
      headers: { "content-type": "application/json", ...(o.token && { Authorization: o.token }) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    }, { remoteAddr: { hostname: o.ip ?? "1.1.1.1" } });
    return { status: r.status, json: r.status === 204 ? null : await r.json() };
  };
  const guest = async (body?: unknown) => {
    const r = await call("gu_users/auth-as-guest", { body });
    assertEquals(r.status, 200);
    return { token: r.json.token as string, id: r.json.record.id as string, record: r.json.record };
  };
  return { db, app, mailer, call, guest };
}

Deno.test("guests: off unless the collection asks for them, and never for superusers", async () => {
  const t = await setup();
  const off = await t.call("gu_plain/auth-as-guest");
  assertEquals([off.status, off.json.message], [403, "The collection is not configured to allow guest accounts."]);
  assertEquals((await t.call("gu_plain/upgrade-guest", { body: ANA })).status, 403);
  assertEquals((await t.call("_superusers/auth-as-guest")).status, 403);
  assertEquals((await t.call("nope/auth-as-guest")).status, 404);
});

Deno.test("guests: a normal auth response for a record with no email, through hooks and rules", async () => {
  const t = await setup();
  const a = await t.guest({ nome: "Ana" });
  assertEquals([a.record.email, a.record.nome, a.record.origem, a.record.verified], ["", "Ana", "create", false]);
  assertEquals(a.record.collectionName, "gu_users");
  const b = await t.guest();
  assertNotEquals(a.id, b.id);
  // The token is an ordinary one: it refreshes, and the rules see its owner.
  assertEquals((await t.call("gu_users/auth-refresh", { token: a.token })).status, 200);
  const list = await t.call("gu_users/records", { method: "GET", token: a.token });
  assertEquals(list.json.items.map((r: { id: string }) => r.id), [a.id]);
  const patch = await t.call(`gu_users/records/${a.id}`, { method: "PATCH", token: a.token, body: { nome: "Bia" } });
  assertEquals([patch.status, patch.json.nome], [200, "Bia"]);

  assertEquals((await t.call("gu_users/auth-as-guest", { body: { nome: "banned" } })).status, 400);
  assertEquals((await t.call("gu_locked/auth-as-guest")).status, 403);
  const withEmail = await t.call("gu_users/auth-as-guest", { body: ANA });
  assertEquals([withEmail.status, withEmail.json.data.email.code], [400, "validation_guest_credentials"]);
  // The plain create still asks for both.
  const plain = await t.call("gu_users/records", { body: { nome: "x" } });
  assertEquals([plain.status, plain.json.data.password.code], [400, "validation_required"]);
  // Abandoned guests are the blank emails.
  assertEquals(await t.app.store.collection(gu_users).count({ where: { email: { equals: "" } } }), 2);
});

Deno.test("guests: no way in by password, code or reset, and no email or password but by the upgrade", async () => {
  const t = await setup();
  const g = await t.guest();
  assertEquals((await t.call("gu_users/auth-with-password", { body: { identity: "", password: PW } })).status, 400);
  assertEquals((await t.call("gu_users/auth-with-password", { body: { identity: g.id, password: PW } })).status, 400);
  assertEquals((await t.call("gu_users/request-otp", { body: { email: "" } })).status, 400);
  assertEquals((await t.call("gu_users/request-password-reset", { body: { email: "" } })).status, 400);
  await requestOtp(t.db, t.mailer, "gu_users", "");
  const change = await t.call("gu_users/request-email-change", { token: g.token, body: { newEmail: "ana@x.io" } });
  assertEquals(change.status, 400);
  assertEquals(t.mailer.sent.length, 0);
  const patch = (body: unknown) => t.call(`gu_users/records/${g.id}`, { method: "PATCH", token: g.token, body });
  assertEquals((await patch({ email: "ana@x.io" })).status, 400);
  const pw = await patch({ password: PW, passwordConfirm: PW });
  assertEquals(pw.json.data.oldPassword.code, "validation_invalid_old_password");
});

Deno.test("guests: the upgrade keeps the record, kills the old token and allows the login", async () => {
  const t = await setup();
  const g = await t.guest({ nome: "Ana" });
  const up = await t.call("gu_users/upgrade-guest", { token: g.token, body: ANA });
  assertEquals([up.status, up.json.record.id, up.json.record.email], [200, g.id, "ana@x.io"]);
  assertEquals([up.json.record.nome, up.json.record.origem, up.json.record.verified], ["Ana", "update", false]);
  assertEquals((await t.call("gu_users/auth-refresh", { token: g.token })).status, 401);
  assertEquals((await t.call("gu_users/auth-refresh", { token: up.json.token })).status, 200);
  const login = await t.call("gu_users/auth-with-password", { body: { identity: "ana@x.io", password: PW } });
  assertEquals([login.status, login.json.record.id], [200, g.id]);

  const again = await t.call("gu_users/upgrade-guest", { token: up.json.token, body: { ...ANA, email: "b@x.io" } });
  assertEquals([again.status, again.json.message], [400, "The account is not a guest."]);
});

Deno.test("guests: what the upgrade refuses", async () => {
  const t = await setup();
  const up = (token: string | undefined, body: unknown) => t.call("gu_users/upgrade-guest", { token, body });
  const g = await t.guest();
  assertEquals((await up(undefined, ANA)).status, 401);
  const few = await t.call("gu_few/auth-as-guest");
  assertEquals((await up(few.json.token, ANA)).status, 403);
  const bad = await up(g.token, { email: "nope", password: "short", passwordConfirm: "other" });
  assertEquals([bad.json.data.email.code, bad.json.data.password.code, bad.json.data.passwordConfirm.code], [
    "validation_is_email",
    "validation_length_out_of_range",
    "validation_values_mismatch",
  ]);
  await t.app.store.collection(gu_users).create(ANA as never);
  const taken = await up(g.token, ANA);
  assertEquals([taken.status, taken.json.data.email.code], [400, "validation_not_unique"]);
  // Refused, so still the guest it was; the update rule has its say too.
  assertEquals((await t.call("gu_users/auth-refresh", { token: g.token })).status, 200);
  const frozen = await t.guest({ nome: "frozen" });
  assertEquals((await up(frozen.token, { ...ANA, email: "f@x.io" })).status, 404);
});

Deno.test("guests: of two upgrades at once one wins", async () => {
  const t = await setup();
  const g = await t.guest();
  const up = (email: string) => t.call("gu_users/upgrade-guest", { token: g.token, body: { ...ANA, email } });
  const got = await Promise.all([up("a@x.io"), up("b@x.io")]);
  assertEquals(got.map((r) => r.status).sort(), [200, 400]);
});

Deno.test("guests: creation is limited per IP even with settings.rateLimits off", async () => {
  const t = await setup();
  const make = (ip: string) => t.call("gu_few/auth-as-guest", { ip }).then((r) => r.status);
  assertEquals([await make("1.1.1.1"), await make("1.1.1.1"), await make("1.1.1.1")], [200, 200, 429]);
  assertEquals(await make("2.2.2.2"), 200);
});

Deno.test("guests: a table from before them gets an email index that takes blanks, and stays unique", async () => {
  const t = await setup();
  t.db.exec(`DROP INDEX idx_gu_users_email; CREATE UNIQUE INDEX idx_old_name_email ON gu_users (email)`);
  await t.guest();
  await t.guest();
  await t.app.store.collection(gu_users).create(ANA as never);
  assertThrows(() => t.db.exec(`INSERT INTO gu_users (id, created, updated, email) VALUES ('x', '', '', 'ana@x.io')`));
  const plan = t.db.prepare(`EXPLAIN QUERY PLAN SELECT * FROM gu_users WHERE email = ?`).all("ana@x.io");
  assert(String(plan[0].detail).includes("USING INDEX idx_gu_users_email"), JSON.stringify(plan));
});
