import { assert, assertEquals, assertRejects } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import { defineCollection } from "../core/define.ts";
import { registerCollections } from "../core/registry.ts";
import { Logs, LOGS_EVERY_MS } from "../logs/mod.ts";
import { cleanupOAuth } from "../oauth/tables.ts";
import { signAuthToken, verifyAuthToken } from "../auth/jwt.ts";
import { defaultServices } from "./services.ts";
import { Spans } from "../telemetry/store.ts";
import { Tracer } from "../telemetry/tracer.ts";
import { defaultSettings } from "../settings/defaults.ts";
import { dbWith } from "../testing/mod.ts";

const hp_users = defineCollection({ slug: "hp_users", auth: true, fields: [{ name: "nome", type: "text" }] });
registerCollections(hp_users);

const rows = (l: Logs) => Number((l.db.prepare(`SELECT COUNT(*) AS n FROM _logs`).get() as { n: number }).n);

Deno.test("logs: a serve writes them together, and every read sees the ones still waiting", () => {
  const l = new Logs(openDb(), LOGS_EVERY_MS);
  for (let i = 0; i < 5; i++) l.add(0, `m${i}`, { i });
  assertEquals(rows(l), 0);
  assertEquals(l.list({ sort: "message" }).items.map((x) => x.message), ["m0", "m1", "m2", "m3", "m4"]);
  assertEquals(rows(l), 5);
  for (let i = 0; i < 200; i++) l.add(0, "lote", {});
  // A full batch does not wait for the timer.
  assertEquals(rows(l), 205);
  l.add(0, "antes do truncate", {});
  l.truncate();
  assertEquals(l.list({}).totalItems, 0);
});

Deno.test("logs: without a wait each one is written at once", () => {
  const l = new Logs(openDb());
  l.add(0, "m", {});
  assertEquals(rows(l), 1);
});

Deno.test("logs: terminate() of a serve writes what waits", async () => {
  const app = createApp({ db: openDb(), auxDb: openDb(), adminUiDir: false, role: "serve" });
  app.logs.add(0, "ultimo", {});
  assertEquals(rows(app.logs), 0);
  await app.terminate();
  assertEquals(rows(app.logs), 1);
});

Deno.test("traces: the hourly figures count the roots sampling leaves out", async () => {
  const store = new Spans(openDb());
  const t = new Tracer(store, () => ({ ...defaultSettings().traces, sampleRatio: 0 }));
  for (let i = 0; i < 10; i++) await t.span("GET /api/x", {}, () => {});
  await assertRejects(() =>
    t.span("GET /api/x", {}, () => {
      throw new Error("falhou");
    })
  );
  t.flush();
  assertEquals(store.listTraces().totalItems, 1);
  const { total, errors } = store.overview(new Date()).current;
  assertEquals({ total, errors }, { total: 11, errors: 1 });
});

Deno.test("token: one already verified still dies with its tokenKey, its user and its time", async () => {
  const db = await dbWith([hp_users]);
  const app = createApp({ db, adminUiDir: false });
  const u = await app.store.collection("hp_users").create({
    email: "a@b.co",
    password: "12345678",
    passwordConfirm: "12345678",
  });
  const cred = () => defaultServices.credentials(db, "hp_users", { id: u.id })!;
  const token = await signAuthToken("hp_users", cred());
  for (let i = 0; i < 3; i++) assertEquals((await verifyAuthToken(db, token))?.id, u.id);
  // A changed payload with the signature of the good one.
  const [h, , s] = token.split(".");
  const forged = btoa(JSON.stringify({ ...JSON.parse(atob(token.split(".")[1])), refreshable: false }))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  assertEquals(await verifyAuthToken(db, `${h}.${forged}.${s}`), null);
  const short = await signAuthToken("hp_users", cred(), 1);
  assert(await verifyAuthToken(db, short));
  // 1 s of life, up to 0.5 s of rounding and the 1 s of clock leeway the jwt library gives.
  await new Promise((r) => setTimeout(r, 2700));
  assertEquals(await verifyAuthToken(db, short), null);
  db.prepare(`UPDATE hp_users SET "tokenKey" = 'outra' WHERE id = ?`).run(u.id);
  assertEquals(await verifyAuthToken(db, token), null);
  const fresh = await signAuthToken("hp_users", cred());
  assert(await verifyAuthToken(db, fresh));
  db.prepare(`DELETE FROM hp_users WHERE id = ?`).run(u.id);
  assertEquals(await verifyAuthToken(db, fresh), null);
  await app.terminate();
});

Deno.test("cleanup: a step that fails fails the job, and the others still run", async () => {
  const app = createApp({ db: openDb(), auxDb: openDb(), adminUiDir: false });
  cleanupOAuth(app.db);
  app.logs.db.prepare(
    `INSERT INTO _queue_nodes (id, kind, pid, host, started, beat) VALUES ('velho', 'worker', 1, 'h', 0, 0)`,
  ).run();
  // The first step reads this column.
  app.logs.db.exec(`ALTER TABLE _spans RENAME COLUMN created TO criado`);
  await app.queue.runNow("__denobaseCleanup__");
  await app.queue.drain();
  const j = app.db.prepare(`SELECT * FROM _jobs WHERE name = '__denobaseCleanup__'`).get() as Record<string, unknown>;
  assertEquals(j.status, "failed");
  assert(String(j.lastError ?? j.error).includes("traces: "), JSON.stringify(j));
  assertEquals(app.logs.db.prepare(`SELECT 1 FROM _queue_nodes`).all().length, 0);
  await app.terminate();
});
