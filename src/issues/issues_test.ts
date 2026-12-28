import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { openDb } from "../core/db.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import { superusers } from "../core/superusers.ts";
import { collections as notificationCollections, register } from "../notifications/index.ts";
import type { NotificationMessage, Provider } from "../notifications/types.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";
import { ALERT_JOB, COOLDOWN_MS, Issues, MAX_ISSUES, MAX_VARIANTS, SPIKE_MIN } from "./mod.ts";

registerCollections(...notificationCollections);

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 5, 10, 0, 0);
const TO_ALL = { provider: "fake", to: "1" };

const boom = (message: string) => {
  const e = new Error(message);
  e.stack = `Error: ${message}\n    at pay (file:///srv/app/pay.ts:4:2)`;
  return e;
};
const events = (i: Issues) => i.due().map((d) => d.events);

Deno.test("issues: a flood of one error is one row with the exact count, and one alert due", () => {
  const i = new Issues(openDb());
  i.alert(TO_ALL);
  for (let n = 0; n < 500; n++) {
    i.record(boom(`payment ${crypto.randomUUID()} took ${n}ms`), "POST /api/pay", "", T0 + n);
  }
  const { items, totalItems } = i.list({}, T0);
  assertEquals([totalItems, items[0].count, items[0].where, items[0].state], [1, 500, "POST /api/pay", "open"]);
  assertEquals([items[0].first, items[0].last], ["2026-01-05 10:00:00.000Z", "2026-01-05 10:00:00.499Z"]);
  assertEquals([items[0].hours.length, items[0].hours[23]], [24, 500]);
  // 500 in an hour is a spike too, but it is new and nobody was told yet.
  assertEquals(events(i)[0][0], "new");
});

Deno.test("issues: a serve gathers in memory and writes on the flush", async () => {
  const i = new Issues(openDb(), 60_000);
  for (let n = 0; n < 3; n++) i.record(boom("x"), "", "", T0);
  assertEquals(i.db.prepare("SELECT COUNT(*) AS n FROM _issues").get()!.n, 0);
  assertEquals(i.list().items.map((x) => x.count), [3]);
  await i.close();
});

Deno.test("issues: written inside nobody's transaction, whose rollback would take the counts along", async () => {
  const i = new Issues(openDb());
  i.db.exec("BEGIN");
  i.record(boom("x"), "", "", T0);
  i.db.exec("ROLLBACK");
  assertEquals(i.list().totalItems, 1);
  await i.close();
});

Deno.test("issues: messages normalizing did not catch stop making new issues at a cap per place", () => {
  const i = new Issues(openDb());
  const word = (n: number) => String.fromCharCode(97 + n % 26, 97 + Math.floor(n / 26));
  for (let n = 0; n < 300; n++) i.record(boom(`no such thing ${word(n)}`), "", "", T0);
  const { items, totalItems } = i.list({ perPage: 200 });
  assertEquals(totalItems, MAX_VARIANTS + 1);
  assertEquals(items.reduce((a, x) => a + x.count, 0), 300);
});

Deno.test("issues: resolved, it reopens as regressed only for an error after the resolve", () => {
  const i = new Issues(openDb());
  i.alert(TO_ALL);
  i.record(boom("x"), "", "", T0);
  i.alerted(i.due(), T0);
  const [{ id }] = i.list().items;
  assertEquals(i.setState(id, "resolved", T0 + 1000).state, "resolved");
  assertEquals([i.list({ state: "open" }).totalItems, i.list({ state: "resolved" }).totalItems], [0, 1]);
  i.record(boom("x"), "", "", T0 + 500);
  assertEquals([i.get(id).state, i.get(id).count, events(i)], ["resolved", 2, []]);
  // Within the cooldown: someone resolved it, so its return is news.
  i.record(boom("x"), "", "", T0 + 2000);
  assertEquals([i.get(id).state, events(i)], ["open", [["regressed"]]]);
  assertThrows(() => i.setState("nope", "resolved"), ApiError);
});

Deno.test("issues: a spike is far above the issue's own rate, at most once per cooldown", () => {
  const i = new Issues(openDb());
  i.alert({ ...TO_ALL, on: ["spike"] });
  const times = (n: number, at: number) => {
    for (let k = 0; k < n; k++) i.record(boom("x"), "", "", at);
  };
  for (let h = 24; h > 0; h--) times(5, T0 - h * HOUR);
  assertEquals(events(i), []);
  times(SPIKE_MIN - 1, T0);
  assertEquals(events(i), []);
  times(1, T0);
  assertEquals(events(i), [["spike"]]);
  i.alerted(i.due(), T0);
  times(50, T0 + 1);
  assertEquals(events(i), []);
  // The first spike is in the mean by now.
  times(SPIKE_MIN + 20, T0 + COOLDOWN_MS);
  assertEquals(events(i), [["spike"]]);
});

Deno.test("issues: two processes on one file add up, and only the first sees it as new", async () => {
  const dir = await Deno.makeTempDir();
  const [a, b] = [openDb(`${dir}/aux.db`), openDb(`${dir}/aux.db`)].map((db) => new Issues(db));
  try {
    a.alert(TO_ALL), b.alert(TO_ALL);
    a.record(boom("x"), "", "", T0);
    a.alerted(a.due(), T0);
    b.record(boom("x"), "", "", T0 + 1);
    assertEquals([a.list().items.map((x) => x.count), events(b)], [[2], []]);
  } finally {
    a.db.close(), b.db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("issues: cleanup drops old hours and issues, the rows past the cap and alerts nobody sent", async () => {
  const i = new Issues(openDb());
  i.alert(TO_ALL);
  const now = T0 + 100 * 24 * HOUR;
  i.record(boom("open and old"), "", "", T0);
  i.record(boom("resolved"), "", "", now - 40 * 24 * HOUR);
  i.setState(i.list().items[0].id, "resolved", now - 39 * 24 * HOUR);
  i.record(boom("recent"), "", "", now - 8 * 24 * HOUR);
  await i.cleanup(now);
  assertEquals(i.list().items.map((x) => x.message), ["recent"]);
  assertEquals(i.db.prepare("SELECT COUNT(*) AS n FROM _issue_hours").get()!.n, 0);
  assertEquals(i.due(), []);
  i.db.exec(`WITH RECURSIVE n(v) AS (SELECT 1 UNION ALL SELECT v + 1 FROM n WHERE v < ${MAX_ISSUES + 50})
    INSERT INTO _issues (fingerprint, last) SELECT 'f' || v, ${now} + v FROM n`);
  await i.cleanup(now);
  assertEquals(i.list().totalItems, MAX_ISSUES);
});

Deno.test("issues.alert: refuses a rule that could never send", () => {
  const i = new Issues(openDb());
  assertThrows(() => i.alert({ to: "1" }), Error, "provider or a route");
  assertThrows(() => i.alert({ provider: "a", route: "b", to: "1" }), Error, "provider or a route");
  assertThrows(() => i.alert({ provider: "a", to: [] }), Error, "no one");
  assertThrows(() => i.alert({ provider: "a", to: "1", on: ["nope" as "new"] }), Error, "unknown event");
  const off = i.alert(TO_ALL);
  assertEquals(i.rules.length, 1);
  off(), off();
  assertEquals(i.rules.length, 0);
});

class FakeProvider implements Provider {
  readonly id = "fake";
  readonly channels = ["whatsapp"] as const;
  readonly sent: NotificationMessage[] = [];
  down = false;
  send(m: NotificationMessage) {
    if (this.down) return Promise.reject(new Error("provider is down"));
    this.sent.push(m);
    return Promise.resolve({ externalId: String(this.sent.length) });
  }
  status() {
    return { state: "connected" as const };
  }
}

async function setup() {
  const cs = [superusers, ...notificationCollections];
  const db = await dbWith(cs);
  const app = createApp({ db, mailer: new MemoryMailer(), collections: cs, adminUiDir: false });
  const fake = new FakeProvider();
  const n = await register(app, { providers: () => [fake], backoffMs: () => 0 });
  await n.configure("fake", { enabled: true });
  // A service answers calls once it has stayed up a second.
  while (!app.services.local("notifications")) await new Promise((r) => setTimeout(r, 20));
  app.http.get("/api/boom/:id", (c) => {
    throw new TypeError(`order ${c.req.param("id")} is broken`);
  });
  app.http.get("/api/refused", () => {
    throw new ApiError(400, "no");
  });
  const su = await app.store.collection(superusers).create(
    { email: "su@x.io", password: "12345678", passwordConfirm: "12345678" } as never,
  );
  const token = await tokenFor(db, "_superusers", su);
  const call = async (method: string, path: string, auth = token, body?: unknown) => {
    const headers = { ...(auth ? { Authorization: auth } : {}), "content-type": "application/json" };
    const r = await app.http.request(path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, json: await r.json() };
  };
  /** Runs the digest (due a little later than now) and the alerts it enqueued. */
  const deliver = async (ms = 60_000) => {
    await app.issues.settled();
    await app.queue.drain({ now: Date.now() + ms });
    await app.queue.drain();
  };
  return { app, fake, call, deliver };
}

/** The errors these tests cause are printed by the app. */
async function quiet(fn: () => Promise<void>) {
  const error = console.error;
  console.error = () => {};
  try {
    await fn();
  } finally {
    console.error = error;
  }
}

Deno.test("issues: 500s and failed job runs are recorded with their trace; refusals are not; the answer is PB's", () =>
  quiet(async () => {
    const { app, call } = await setup();
    const r = await call("GET", "/api/boom/7");
    assertEquals([r.status, r.json], [500, {
      status: 500,
      message: "Something went wrong while processing your request.",
      data: {},
    }]);
    await call("GET", "/api/boom/8");
    await call("GET", "/api/refused");
    app.queue.define("fails", () => {
      throw new RangeError("bad qty 3");
    }, { maxAttempts: 1 });
    await app.queue.enqueue("fails");
    await app.queue.drain();
    const items = app.issues.list().items.toSorted((a, b) => a.type < b.type ? 1 : -1);
    assertEquals(items.map((i) => [i.type, i.where, i.count]), [
      ["TypeError", "GET /api/boom/:id", 2],
      ["RangeError", "job fails", 1],
    ]);
    app.tracer.flush();
    for (const i of items) assert(app.traces.getTrace(i.lastTrace), i.type);
    await app.terminate();
  }));

Deno.test("issues API: superusers only; lists by state, resolves, refuses another state", () =>
  quiet(async () => {
    const { app, call } = await setup();
    await call("GET", "/api/boom/1");
    for (const [m, p] of [["GET", ""], ["GET", "/x"], ["PATCH", "/x"]]) {
      assertEquals((await call(m, `/api/_denobase/issues${p}`, "")).status, 401, `${m} ${p}`);
    }
    const { json } = await call("GET", "/api/_denobase/issues?state=open");
    const [{ id }] = json.items;
    assertEquals((await call("PATCH", `/api/_denobase/issues/${id}`, undefined, { state: "gone" })).status, 400);
    assertEquals(
      (await call("PATCH", `/api/_denobase/issues/${id}`, undefined, { state: "resolved" })).json.state,
      "resolved",
    );
    assertEquals((await call("GET", "/api/_denobase/issues?state=open")).json.totalItems, 0);
    assertEquals((await call("GET", `/api/_denobase/issues/${id}`)).json.count, 1);
    assertEquals((await call("GET", "/api/_denobase/issues/nope")).status, 404);
    await app.terminate();
  }));

Deno.test("issues.alert: what broke together comes in one message per person, once", () =>
  quiet(async () => {
    const { app, fake, call, deliver } = await setup();
    app.issues.alert({ provider: "fake", to: ["1", "2"], on: ["new"] });
    for (let n = 0; n < 20; n++) await call("GET", `/api/boom/${n}`);
    app.issues.record(boom("another"), "job x");
    await deliver();
    assertEquals(fake.sent.map((m) => m.to).sort(), ["1", "2"]);
    assertStringIncludes(fake.sent[0].text!, "2 issues");
    assertStringIncludes(fake.sent[0].text!, "TypeError: order 19 is broken");
    assertStringIncludes(fake.sent[0].text!, "/_/#/issues");
    await call("GET", "/api/boom/99");
    await deliver(10 * 60_000);
    assertEquals(fake.sent.length, 2);
    await app.terminate();
  }));

Deno.test("issues.alert: an alert that fails ends there: no issue about it, no other alert", () =>
  quiet(async () => {
    const { app, fake, call, deliver } = await setup();
    app.issues.alert(TO_ALL);
    fake.down = true;
    await call("GET", "/api/boom/1");
    // Far enough for every retry of the alert.
    for (let n = 1; n < 8; n++) await deliver(n * HOUR);
    const alerts = app.queue.list({}).items.filter((j) => j.name === ALERT_JOB);
    assertEquals(alerts.map((j) => [j.status, j.attempts]), [["failed", 3]]);
    assertEquals(app.issues.list().totalItems, 1);
    assertEquals(app.issues.due(), []);
    await app.issues.cleanup();
    fake.down = false;
    await deliver(9 * HOUR);
    assertEquals(fake.sent, []);
    await app.terminate();
  }));
