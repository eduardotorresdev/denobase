import { assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { defineCollection } from "../core/define.ts";
import { collectionId, registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";

Deno.env.set("BCRYPT_COST", "4");

const all = () => true;
const rl_users = defineCollection({ slug: "rl_users", auth: true, fields: [], access: { read: all } });
const rl_others = defineCollection({ slug: "rl_others", auth: true, fields: [] });
const rl_posts = defineCollection({
  slug: "rl_posts",
  fields: [{ name: "nome", type: "text" }],
  access: { read: all, create: all },
});
registerCollections(rl_users, rl_others, rl_posts);

const PW = "12345678";
const rule = (label: string, maxRequests: number, audience = "") => ({ label, audience, duration: 60, maxRequests });

async function setup(rules?: ReturnType<typeof rule>[], excludedIPs: string[] = []) {
  const db = await dbWith([superusers, rl_users, rl_others, rl_posts]);
  const app = createApp({
    db,
    mailer: new MemoryMailer(),
    settings: { batch: { enabled: true }, ...(rules && { rateLimits: { enabled: true, rules, excludedIPs } }) },
  });
  const mk = async (col: typeof superusers) => {
    const data = { email: "ana@x.io", password: PW, passwordConfirm: PW };
    return await tokenFor(db, col.slug, await app.store.collection(col).create(data as never));
  };
  const call = async (method: string, path: string, o: { ip?: string; token?: string; body?: unknown } = {}) => {
    const r = await app.http.request(path, {
      method,
      headers: { "content-type": "application/json", ...(o.token && { Authorization: o.token }) },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    }, { remoteAddr: { hostname: o.ip ?? "1.1.1.1" } });
    return { status: r.status, json: await r.json() };
  };
  const login = async (o: { ip?: string; col?: string } = {}) =>
    (await call("POST", `/api/collections/${o.col ?? "rl_users"}/auth-with-password`, {
      ip: o.ip,
      body: { identity: "ana@x.io", password: "wrong" },
    })).status;
  const statuses = async (n: number, fn: () => Promise<number>) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) out.push(await fn());
    return out;
  };
  return { app, db, mk, call, login, statuses };
}

Deno.test("rate limits: off by default", async () => {
  const t = await setup();
  assertEquals(await t.statuses(5, t.login), Array(5).fill(400));
});

Deno.test("rate limits: a tag counts per collection and IP, and answers PB's 429", async () => {
  const t = await setup([rule("*:auth", 2)]);
  await t.mk(rl_users);
  assertEquals(await t.statuses(3, t.login), [400, 400, 429]);
  const r = await t.call("POST", "/api/collections/rl_users/auth-with-password", { body: {} });
  assertEquals(r.json, { status: 429, message: "Too Many Requests.", data: {} });
  // The collection id is the same collection.
  assertEquals(await t.login({ col: collectionId(rl_users) }), 429);
  assertEquals([await t.login({ ip: "2.2.2.2" }), await t.login({ col: "rl_others" })], [400, 400]);
  assertEquals((await t.call("GET", "/api/collections/rl_users/auth-methods")).status, 200);
  // A request without a connection (in process) has no IP to count by.
  assertEquals(await t.statuses(3, () => t.login({ ip: "" })), [400, 400, 400]);
});

Deno.test("rate limits: the collection's own rule wins, audiences are told apart, paths match by prefix", async () => {
  const t = await setup([rule("rl_posts:list", 1, "@guest"), rule("*:list", 2), rule("/api/", 3)]);
  const token = await t.mk(rl_users);
  const list = (o = {}) => t.call("GET", "/api/collections/rl_posts/records", o).then((r) => r.status);
  assertEquals(await t.statuses(2, list), [200, 429]);
  assertEquals(await t.statuses(3, () => list({ token })), [200, 200, 429]);
  // What no other rule names shares the bucket of the "/api/" one; a page outside it is not limited.
  assertEquals(await t.statuses(2, () => t.call("GET", "/api/health").then((r) => r.status)), [200, 200]);
  assertEquals((await t.call("GET", "/api/nope")).status, 404);
  assertEquals((await t.call("GET", "/api/health")).status, 429);
  assertEquals((await t.call("GET", "/nope")).status, 404);
});

Deno.test("rate limits: superusers and excluded IPs are never limited", async () => {
  const t = await setup([rule("/api/", 1)], ["10.0.0.0/8"]);
  const token = await t.mk(superusers);
  const health = (o: { ip?: string; token?: string }) => () => t.call("GET", "/api/health", o).then((r) => r.status);
  assertEquals(await t.statuses(3, health({ token })), [200, 200, 200]);
  assertEquals(await t.statuses(3, health({ ip: "10.9.9.9" })), [200, 200, 200]);
  assertEquals(await t.statuses(2, health({})), [200, 429]);
});

Deno.test("rate limits: saving the settings applies them and starts the counters over", async () => {
  const t = await setup([rule("/api/", 1)]);
  const token = await t.mk(superusers);
  const health = () => t.call("GET", "/api/health").then((r) => r.status);
  assertEquals(await t.statuses(2, health), [200, 429]);
  const patch = (rateLimits: unknown) => t.call("PATCH", "/api/settings", { token, body: { rateLimits } });
  const bad = await patch({ rules: [rule("/api/", 0)] });
  assertEquals([bad.status, bad.json.data.rateLimits.rules["0"].maxRequests.code], [400, "validation_required"]);
  assertEquals(await health(), 429);
  assertEquals((await patch({ rules: [rule("/api/", 2)] })).status, 200);
  assertEquals(await t.statuses(3, health), [200, 200, 429]);
  assertEquals((await patch({ enabled: false })).status, 200);
  assertEquals(await t.statuses(3, health), [200, 200, 200]);
});

Deno.test("rate limits: each request of a batch counts, and one over the limit rolls it back", async () => {
  const t = await setup([rule("rl_posts:create", 2)]);
  const batch = (n: number) =>
    t.call("POST", "/api/batch", {
      body: {
        requests: Array.from({ length: n }, () => ({
          method: "POST",
          url: "/api/collections/rl_posts/records",
          body: { nome: "a" },
        })),
      },
    });
  const r = await batch(3);
  assertEquals([r.status, r.json.data.requests["2"].response.status], [400, 429]);
  assertEquals(await t.app.store.collection(rl_posts).count(), 0);
  // The plain route has its own count, as in PB.
  assertEquals((await t.call("POST", "/api/collections/rl_posts/records", { body: { nome: "b" } })).status, 200);
});

Deno.test("rate limits: the reads of a POST /api/query and an aggregate count as the lists they are", async () => {
  const t = await setup([rule("rl_posts:list", 2)]);
  const read = { collection: "rl_posts" };
  const r = await t.call("POST", "/api/query", { body: { a: read, b: read, c: read } });
  assertEquals([r.json.a.status, r.json.b.status, r.json.c.status], [200, 200, 429]);
  const totals = () => t.call("GET", "/api/collections/rl_posts/aggregate").then((x) => x.status);
  assertEquals(await t.statuses(3, totals), [200, 200, 429]);
});

Deno.test("rate limits: an upsert and the writes by filter fall under the rules of what they do", async () => {
  const t = await setup([rule("rl_posts:create", 1), rule("rl_posts:update", 1), rule("rl_posts:delete", 1)]);
  const at = (method: string) => async () =>
    (await t.call(method, "/api/collections/rl_posts/records", { body: {} })).status === 429 ? 429 : 0;
  for (const m of ["PUT", "PATCH", "DELETE"]) assertEquals(await t.statuses(2, at(m)), [0, 429], m);
});
