import { assert, assertEquals, assertRejects } from "@std/assert";
import type { DatabaseSync } from "node:sqlite";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { openDb, tx } from "../core/db.ts";
import { ApiError } from "../core/errors.ts";
import { registerCollections } from "../core/registry.ts";
import type { CollectionConfig } from "../core/types.ts";
import { find, makeReq } from "../engine/mod.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { defineView, from } from "../view/mod.ts";
import { readAway, Reader, type ReaderOptions, readRows } from "./reader.ts";

const open = { read: () => true };
const rd_owners: CollectionConfig = { slug: "rd_owners", fields: [{ name: "name", type: "text" }], access: open };
const rd_rows: CollectionConfig = {
  slug: "rd_rows",
  fields: [
    { name: "note", type: "text" },
    { name: "kind", type: "text" },
    { name: "owner", type: "relationship", relationTo: "rd_owners" },
  ],
  indexes: [{ fields: ["kind"] }],
  access: open,
};
const rd_view = defineView({
  slug: "rd_view",
  query: from(rd_rows).select({ note: "note", who: "owner.name" }),
  access: open,
});
const ALL = [rd_owners, rd_rows, rd_view];
registerCollections(...ALL);

const ROWS = 300;

/** A file db with 300 rows, where 100 already make a table big. */
async function withReader(
  fn: (t: { db: DatabaseSync; reader: Reader; path: string }) => Promise<void>,
  opts: ReaderOptions = {},
): Promise<void> {
  const dir = await Deno.makeTempDir();
  const path = `${dir}/data.db`;
  const db = await dbWith(ALL, openDb(path));
  const reader = new Reader({ heavyRows: 100, ...opts });
  try {
    db.exec(`INSERT INTO rd_owners (id, name) VALUES ('o1', 'Ana'), ('o2', 'Bia');
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${ROWS})
      INSERT INTO rd_rows (id, note, kind, owner) SELECT 'r' || i, 'Nota ação ' || i, 'k' || (i % 100), 'o' || (i % 2 + 1) FROM n`);
    reader.attach(db);
    await fn({ db, reader, path });
  } finally {
    await reader.close();
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
}

const SCAN = `SELECT COUNT(*) AS n FROM "rd_rows" WHERE fold("rd_rows"."note") LIKE ?`;
/** 27 million steps: long enough to be caught running, short enough to end by itself. */
const SLOW =
  `SELECT COUNT(*) AS n FROM "rd_rows" "a" JOIN "rd_rows" "b" JOIN "rd_rows" "c" WHERE "a"."note" != "c"."id"`;

Deno.test("only a statement that scans a big table leaves the caller's connection", () =>
  withReader(async ({ db }) => {
    const away = (sql: string, params: string[] = [], stopsAt?: number) => {
      const r = readAway(db, sql, params, stopsAt);
      r?.catch(() => {});
      return r !== undefined;
    };
    assertEquals(away(SCAN, ["%acao 7%"]), true);
    assertEquals(away(`SELECT * FROM "rd_rows" WHERE "id" = ?`, ["r1"]), false);
    assertEquals(away(`SELECT * FROM "rd_rows" WHERE "kind" = ?`, ["k1"]), false);
    assertEquals(away(`SELECT * FROM "rd_owners" WHERE "name" = ?`, ["Ana"]), false);
    // An alias, and the source of a view.
    assertEquals(away(`SELECT 1 FROM "rd_owners" LEFT JOIN "rd_rows" "x" ON "x"."note" = "rd_owners"."name"`), true);
    assertEquals(away(`SELECT * FROM "rd_view" WHERE "note" = ?`, ["a"]), true);
    // A page of the whole table stops at its LIMIT, unless it has to sort first or starts far in.
    const page = `SELECT * FROM "rd_rows" ORDER BY`;
    assertEquals(away(`${page} "kind" LIMIT 10`, [], 10), false);
    assertEquals(away(`${page} "note" LIMIT 10`, [], 10), true);
    assertEquals(away(`${page} "kind" LIMIT 10 OFFSET 200`, [], 210), true);
    await readRows(db, SCAN, ["%"]);
  }));

Deno.test("the thread answers as the connection does, and sees every write committed before", () =>
  withReader(async ({ db, reader }) => {
    const n = async (like: string) => (await readRows<{ n: number }>(db, SCAN, [like]))[0].n;
    assertEquals(await n("%acao%"), ROWS);
    assertEquals(reader.answered, 1);
    for (let i = 0; i < 20; i++) {
      db.prepare(`INSERT INTO rd_rows (id, note) VALUES (?, 'fresh')`).run(`f${i}`);
      assertEquals(await n("%fresh%"), i + 1);
    }
    assertEquals(reader.answered, 21);
    // A change of schema under the thread's prepared statement.
    db.exec("ALTER TABLE rd_rows ADD COLUMN extra TEXT");
    assertEquals(await n("%fresh%"), 20);
  }));

Deno.test("inside a transaction the caller's connection reads, so it sees its own writes", () =>
  withReader(async ({ db, reader }) => {
    await tx(db, async () => {
      db.exec(`INSERT INTO rd_rows (id, note) VALUES ('t', 'uncommitted')`);
      assertEquals(readAway(db, SCAN, ["%uncommitted%"]), undefined);
      assertEquals((await readRows(db, SCAN, ["%uncommitted%"]))[0].n, 1);
    });
    db.exec("BEGIN");
    assertEquals(readAway(db, SCAN, ["%"]), undefined);
    db.exec("COMMIT");
    assertEquals(reader.answered, 0);
  }));

Deno.test("the thread that serves goes on while a heavy read runs", () =>
  withReader(async ({ db }) => {
    let done = false;
    const slow = readRows<{ n: number }>(db, SLOW).then((r) => (done = true, r));
    let turns = 0;
    while (!done && turns < 5) {
      await new Promise((r) => setTimeout(r, 1));
      assertEquals(db.prepare("SELECT id FROM rd_rows WHERE id = 'r1'").get()?.id, "r1");
      turns++;
    }
    assertEquals([turns, done], [5, false]);
    assertEquals((await slow)[0].n, ROWS ** 3);
  }));

Deno.test("a query past the timeout is a 400 and the next one gets a fresh thread", () =>
  withReader(async ({ db, reader }) => {
    const slow = readRows(db, SLOW), next = readRows<{ n: number }>(db, SCAN, ["%acao%"]);
    assertEquals(((await assertRejects(() => slow, ApiError)) as ApiError).status, 400);
    assertEquals((await next)[0].n, ROWS);
    assertEquals(reader.answered, 1);
  }, { timeoutMs: 100 }));

Deno.test("what the thread cannot answer the connection does: a full queue, a function of the app, an error", () =>
  withReader(async ({ db, reader }) => {
    const first = readRows(db, SLOW), second = readAway(db, SCAN, ["%"]);
    assert(second);
    assertEquals(readAway(db, SCAN, ["%"]), undefined);
    await Promise.all([first, second]);
    const answered = reader.answered;
    db.function("app_fn", () => "Nota");
    const own = `SELECT COUNT(*) AS n FROM "rd_rows" WHERE "note" > app_fn()`;
    assertEquals((await readRows<{ n: number }>(db, own))[0].n, ROWS);
    const bad = `SELECT * FROM "rd_rows" WHERE json_extract("note", '$') = 1`;
    const here = (() => {
      try {
        return db.prepare(bad).all();
      } catch (e) {
        return (e as Error).message;
      }
    })();
    assertEquals((await assertRejects(() => readRows(db, bad), Error)).message, here);
    assertEquals(reader.answered, answered);
  }, { maxQueue: 1 }));

Deno.test("paused (a restore) or closed, reads stay here, those in flight included; resumed, they leave again", () =>
  withReader(async ({ db, reader }) => {
    const n = async () => (await readRows<{ n: number }>(db, SCAN, ["%acao%"]))[0].n;
    const inFlight = [n(), n(), n()];
    await reader.pause();
    assertEquals(await Promise.all(inFlight), [ROWS, ROWS, ROWS]);
    assertEquals([await n(), reader.answered], [ROWS, 0]);
    reader.resume();
    assertEquals([await n(), reader.answered], [ROWS, 1]);
    await reader.close();
    reader.resume();
    assertEquals([await n(), reader.answered], [ROWS, 1]);
  }));

Deno.test("an idle thread stops, and the next heavy read starts another", () =>
  withReader(async ({ db, reader }) => {
    for (let i = 1; i <= 2; i++) {
      await readRows(db, SCAN, ["%"]);
      assertEquals(reader.answered, i);
      await new Promise((r) => setTimeout(r, 60));
    }
  }, { idleMs: 10 }));

Deno.test("a db in memory or outside WAL keeps its reads", async () => {
  const reader = new Reader({ heavyRows: 0 });
  const dir = await Deno.makeTempDir();
  const file = openDb(`${dir}/d.db`);
  file.exec("PRAGMA journal_mode = DELETE");
  for (const db of [openDb(), file]) {
    db.exec(`CREATE TABLE "rd_rows" (note TEXT); INSERT INTO rd_rows VALUES ('a'), ('b')`);
    reader.attach(db);
    assertEquals(readAway(db, SCAN, ["%"]), undefined);
    db.close();
  }
  await Deno.remove(dir, { recursive: true });
});

Deno.test("lists and counts of records are the same through the thread", () =>
  withReader(async ({ db, reader }) => {
    const app = createApp({ db, mailer: new MemoryMailer() });
    const ask = async (args: Record<string, unknown>) => {
      const r = await find({ collection: "rd_rows", req: makeReq(app.store), overrideAccess: true, ...args });
      return { ...r, items: r.items.map((d) => ({ ...d })) };
    };
    const calls = [
      { filter: "note ~ 'ação 1'", perPage: 5 },
      { filter: "note ~ 'ação 1'", perPage: 5, page: 3, sort: "-note" },
      { filter: "owner.name = 'Ana'", sort: "owner.name,-note", perPage: 7 },
      { filter: "note ~ 'none'" },
      { filter: "note ~ 'ação'", skipTotal: true, perPage: 3 },
      { sort: "note", perPage: 4 },
      { collection: "rd_view", filter: "who = 'Bia'", perPage: 6 },
    ];
    // The app's own reader leaves tables this small alone; the test's takes its place for the second pass.
    const plain = [];
    for (const c of calls) plain.push(await ask(c));
    assertEquals(reader.answered, 0);
    reader.attach(db);
    for (const [i, c] of calls.entries()) assertEquals(await ask(c), plain[i], JSON.stringify(c));
    assert(reader.answered >= calls.length);
    const rows = createStore(db).collection("rd_rows");
    const where = { note: { like: "ação 2" } };
    assertEquals(await rows.count({ where }), (await rows.find({ where })).length);
    await assertRejects(() => ask({ filter: "nope = 1" }), ApiError);
    await app.terminate();
  }));
