import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import { superusers } from "../core/superusers.ts";
import type { CollectionConfig } from "../core/types.ts";
import { compilePb, parsePbSort } from "../query/mod.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";
import { explainSlow, restoreConstants, type SlowQuery } from "./slow_queries.ts";
import type { SpanRecord } from "./span.ts";
import { normalizeSql } from "./sql.ts";
import { type SlowQueryGroup, Spans } from "./store.ts";

const sq_customers: CollectionConfig = { slug: "sq_customers", fields: [{ name: "team", type: "text" }] };
const sq_orders: CollectionConfig = {
  slug: "sq_orders",
  fields: [
    { name: "status", type: "text" },
    { name: "total", type: "number" },
    { name: "note", type: "text" },
    { name: "meta", type: "json" },
    { name: "tags", type: "select", hasMany: true, options: ["a", "b"] },
    { name: "customer", type: "relationship", relationTo: "sq_customers" },
  ],
};
const cs = [sq_customers, sq_orders];

/** The text a list request leaves on its span. */
function listSql(filter: string, sort: string): string {
  const pb = compilePb(sq_orders, { filter: filter || undefined, sort: sort ? parsePbSort(sort) : undefined }, {
    collections: cs,
    request: null,
    allowHidden: true,
  });
  const where = pb.where ? ` WHERE ${pb.where}` : "";
  return normalizeSql(
    `SELECT "sq_orders".* FROM "sq_orders" ${pb.joins.join(" ")}${where} ${pb.orderBy} LIMIT 30 OFFSET ?`,
  );
}

const group = (sql: string, collection = "sq_orders"): SlowQueryGroup => ({
  sql,
  collection,
  count: 1,
  avgMs: 80,
  maxMs: 80,
  totalMs: 80,
  lastSeen: "",
  traceId: "",
});
const codes = (q: SlowQuery) => q.reasons.map((r) => r.code);

Deno.test("slow queries: a filter no index fits is a full scan, with an entry for `indexes` that serves it", async () => {
  const db = await dbWith(cs);
  const sql = listSql('status="new" && total>5', "");
  const [q] = explainSlow(db, [group(sql)], cs);
  assertEquals(codes(q), ["full_scan"]);
  assertStringIncludes(q.reasons[0].text, "sq_orders");
  assertEquals(q.suggestion?.text, '{ fields: ["status", "total"] }');
  // Nothing was created; once it is, the statement has no reason left.
  assertEquals(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'idx_sq_orders_status_total'`).get(), undefined);
  db.exec(q.suggestion!.sql);
  const [after] = explainSlow(db, [group(sql)], cs);
  assertEquals([codes(after), after.suggestion], [[], null]);
  assert(after.note);
});

Deno.test("slow queries: the index of a sort repeats the statement's expression, its constant from the field", async () => {
  const db = await dbWith(cs);
  const sql = listSql("", "-total");
  assertStringIncludes(sql, `COALESCE("sq_orders"."total", ?)`);
  const [q] = explainSlow(db, [group(sql)], cs);
  assertEquals(codes(q), ["sort"]);
  assertStringIncludes(q.suggestion!.sql, `(COALESCE("total", 0))`);
  db.exec(q.suggestion!.sql);
  assertEquals(codes(explainSlow(db, [group(sql)], cs)[0]), ["index_scan"]);
  // The equality first, so one index filters and orders.
  const [both] = explainSlow(await dbWith(cs), [group(listSql('status="new"', "-created"))], cs);
  assertEquals([codes(both), both.suggestion?.text], [["full_scan", "sort"], '{ fields: ["status", "created"] }']);
  const [mixed] = explainSlow(await dbWith(cs), [group(listSql("", "-created,status"))], cs);
  assertEquals(mixed.suggestion?.text, '{ fields: ["created", "status"], desc: ["created"] }');
});

Deno.test("slow queries: text search, another table's filter and conditions no index serves suggest nothing", async () => {
  const db = await dbWith(cs);
  const of = (filter: string) => explainSlow(db, [group(listSql(filter, ""))], cs)[0];
  for (
    const [filter, code] of [
      ['note~"x"', "text_search"],
      ['customer.team="t"', "join_scan"],
      ['status!="x"', "full_scan"],
      ['tags?="a"', "full_scan"],
      ["meta.x=1", "full_scan"],
      ['status="a" || total=3', "full_scan"],
    ]
  ) {
    const q = of(filter);
    assertEquals([codes(q), q.suggestion], [[code], null], filter);
  }
  assertEquals(of('note~"x" && status="a"').suggestion?.text, '{ fields: ["status"] }');
});

Deno.test("slow queries: no suggestion when unsure (a constant that is not known, a partial index in the way)", async () => {
  const db = await dbWith(cs);
  const own = explainSlow(db, [group(normalizeSql("SELECT * FROM sq_orders ORDER BY COALESCE(total, 5)"), "")], cs)[0];
  assertEquals(own.suggestion, null);
  assertStringIncludes(own.note, "constant");
  db.exec(`CREATE INDEX p ON sq_orders ("status") WHERE total = 0`);
  assertEquals(explainSlow(db, [group(listSql('status="new"', ""))], cs)[0].suggestion, null);
});

Deno.test("slow queries: only a single read is explained, and nothing it holds is run", async () => {
  const db = await dbWith(cs);
  const statements = [
    "DELETE FROM sq_orders",
    `SELECT ?; DROP TABLE sq_orders`,
    `WITH v(a) AS (VALUES (?)) UPDATE sq_orders SET status = v.a FROM v WHERE id = v.a`,
    "SELECT * FROM gone",
    `SELECT ${"x".repeat(2000)}...`,
  ];
  for (const q of explainSlow(db, statements.map((s) => group(s)), cs)) {
    assertEquals([q.plan, q.reasons, q.suggestion], [[], [], null], q.sql);
    assert(q.note, q.sql);
  }
  assert(db.prepare("SELECT COUNT(*) FROM sq_orders").get());
});

Deno.test("restoreConstants: the zero of each field type, by the alias's table; json has none", () => {
  const at = (field: string) =>
    restoreConstants(`SELECT 1 FROM "sq_orders" "x" WHERE COALESCE("x"."${field}", ?) = ?`, cs)
      .match(/COALESCE\([^)]*\)/)![0];
  assertEquals(["status", "total", "tags", "meta", "created", "nope"].map(at), [
    `COALESCE("x"."status", '')`,
    `COALESCE("x"."total", 0)`,
    `COALESCE("x"."tags", '[]')`,
    `COALESCE("x"."meta", ?)`,
    `COALESCE("x"."created", '')`,
    `COALESCE("x"."nope", ?)`,
  ]);
});

let seq = 0;
function span(over: Partial<SpanRecord>): SpanRecord {
  return {
    id: (++seq).toString(16).padStart(16, "0"),
    traceId: "a".repeat(32),
    parentId: "",
    name: "db.query",
    kind: 2,
    status: 0,
    start: Date.UTC(2026, 0, 1, 10) * 1000,
    duration: 60,
    root: false,
    attributes: { "db.query.text": "SELECT a", "db.collection.name": "x" },
    events: [],
    ...over,
  };
}

Deno.test("slowQueries: groups by text, the most total time first, with the trace of the slowest run", () => {
  const s = new Spans(openDb());
  const other = { "db.query.text": "SELECT b" };
  s.insertMany([
    span({ duration: 60 }),
    span({ duration: 100, traceId: "b".repeat(32), start: Date.UTC(2026, 0, 1, 9) * 1000 }),
    span({ duration: 900, attributes: other }),
    span({ duration: 5, status: 2, attributes: { "db.query.text": "SELECT failed" } }),
    span({ duration: 70, attributes: {} }),
  ]);
  const got = s.slowQueries();
  assertEquals(got.map((g) => [g.sql, g.collection, g.count, g.avgMs, g.maxMs, g.totalMs]), [
    ["SELECT b", "", 1, 900, 900, 900],
    ["SELECT a", "x", 2, 80, 100, 160],
  ]);
  assertEquals([got[1].traceId, got[1].lastSeen], ["b".repeat(32), "2026-01-01 10:00:00.000Z"]);
  assertEquals(s.slowQueries({ since: "2026-01-01 09:30:00.000Z" }).map((g) => g.count), [1, 1]);
  assertEquals(s.slowQueries({ limit: 1 }).length, 1);
});

Deno.test("GET /api/traces/queries: superusers only; the groups explained against the app's db", async () => {
  const all = [superusers, ...cs];
  const db = await dbWith(all);
  const app = createApp({ db, collections: all, adminUiDir: false });
  const su = await app.store.collection(superusers).create(
    { email: "su@x.io", password: "12345678", passwordConfirm: "12345678" } as never,
  );
  const sql = listSql('status="new"', "");
  app.traces.insertMany([span({ attributes: { "db.query.text": sql, "db.collection.name": "sq_orders" } })]);
  assertEquals((await app.http.request("/api/traces/queries")).status, 401);
  const headers = { Authorization: await tokenFor(db, "_superusers", su) };
  const body = await (await app.http.request("/api/traces/queries", { headers })).json();
  assertEquals([body.recording, body.overMs, body.items.length], [true, 50, 1]);
  assertEquals([body.items[0].sql, body.items[0].suggestion.text], [sql, '{ fields: ["status"] }']);
  await app.terminate();
});
