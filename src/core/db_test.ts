import { assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { createStore } from "../store/mod.ts";
import { restore } from "../testing/mod.ts";
import { afterCommit, afterRollback, beforeCommit, openDb, tx, txState, writeTx } from "./db.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

Deno.test("concurrent top-level txs do not share a commit or rollback", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  const a = tx(db, async (d) => {
    d.exec("INSERT INTO t VALUES ('a')");
    await sleep(20);
    throw new Error("A fails");
  });
  const b = tx(db, async (d) => {
    await sleep(1);
    d.exec("INSERT INTO t VALUES ('b')");
    return "B ok";
  });
  await assertRejects(() => a, Error, "A fails");
  assertEquals(await b, "B ok");
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["b"]);
});

Deno.test("tx inside tx is a savepoint of the same transaction", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  await tx(db, async (d) => {
    d.exec("INSERT INTO t VALUES ('outer')");
    await assertRejects(() =>
      tx(d, () => {
        d.exec("INSERT INTO t VALUES ('inner')");
        throw new Error("inner");
      })
    );
  });
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["outer"]);
});

Deno.test("afterCommit runs after the outermost commit, never for a rolled-back level", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  const log: string[] = [];
  await tx(db, async (d) => {
    afterCommit(d, () => log.push(`outer saw ${d.isTransaction ? "open" : "committed"}`));
    await tx(d, () => afterCommit(d, () => log.push("inner kept")));
    await assertRejects(() =>
      tx(d, () => {
        afterCommit(d, () => log.push("inner dropped"));
        throw new Error("x");
      })
    );
    log.push("body done");
  });
  assertEquals(log, ["body done", "outer saw committed", "inner kept"]);
  await assertRejects(() =>
    tx(db, () => (afterCommit(db, () => log.push("rolled back")), Promise.reject(new Error())))
  );
  afterCommit(db, () => log.push("no tx runs now"));
  assertEquals(log.slice(3), ["no tx runs now"]);
});

Deno.test("beforeCommit runs once per key inside the outermost transaction, and not after a rollback", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  const log: string[] = [];
  const recalc = () => {
    log.push(`recalc ${db.isTransaction ? "in tx" : "outside"}`);
    db.exec("INSERT INTO t VALUES ('derived')");
  };
  await tx(db, async (d) => {
    await beforeCommit(d, "k", recalc);
    await tx(d, () => beforeCommit(d, "k", recalc));
    await beforeCommit(d, "chain", () => beforeCommit(d, "late", () => void log.push("queued by queued work")));
    log.push("body done");
  });
  assertEquals(log, ["body done", "recalc in tx", "queued by queued work"]);
  assertEquals(db.prepare("SELECT count(*) AS n FROM t").get()?.n, 1);
  await assertRejects(() => tx(db, async (d) => (await beforeCommit(d, "k", recalc), Promise.reject(new Error()))));
  assertEquals(log.length, 3);
  await beforeCommit(db, "k", recalc);
  assertEquals(log.at(-1), "recalc outside");
});

Deno.test("txState is shared inside one transaction and fresh after a commit or a rollback", async () => {
  const db = openDb();
  const marcar = (v: string) => txState(db, "k", () => [] as string[]).push(v);
  await assertRejects(() =>
    tx(db, async () => {
      marcar("a");
      await tx(db, () => void marcar("b"));
      assertEquals(txState(db, "k", () => [] as string[]), ["a", "b"]);
      throw new Error("rollback");
    })
  );
  await tx(db, () => assertEquals(txState(db, "k", () => [] as string[]), []));
  assertEquals(txState(db, "k", () => ["fora"]), ["fora"]);
});

Deno.test("every connection a store or the framework opens has fold(): a ~ filter never fails with no such function", () => {
  const crua = new DatabaseSync(":memory:");
  const conexoes: [string, DatabaseSync][] = [
    ["openDb", openDb()],
    ["restore", restore(openDb().serialize())],
    ["createStore sobre conexao aberta a mao", (createStore(crua), crua)],
  ];
  for (const [origem, db] of conexoes) {
    assertEquals(db.prepare("SELECT fold('Ação') AS f").get()?.f, "acao", origem);
  }
});

/** The SAVEPOINTs fn opens on db. */
async function savepoints(db: DatabaseSync, fn: () => Promise<unknown>): Promise<number> {
  const exec = db.exec.bind(db);
  let n = 0;
  db.exec = (sql: string) => {
    if (/^SAVEPOINT /.test(sql)) n++;
    return exec(sql);
  };
  try {
    await fn();
  } finally {
    db.exec = exec;
  }
  return n;
}

Deno.test("savepoint: false runs inside the level around, and so do the store writes in it", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  const ran: string[] = [];
  const inline = await savepoints(db, () =>
    tx(db, (d) =>
      tx(d, async () => {
        d.exec("INSERT INTO t VALUES ('a')");
        afterCommit(d, () => ran.push("afterCommit"));
        // A store write inherits: no savepoint either.
        await writeTx(d, () => d.exec("INSERT INTO t VALUES ('b')"));
      }, { savepoint: false })));
  assertEquals([inline, ran], [0, ["afterCommit"]]);
  // An explicit tx() keeps its default, a savepoint, even inside such a level; a store write outside one too.
  const kept = await savepoints(db, () =>
    tx(db, async (d) => {
      await tx(d, () => tx(d, () => d.exec("INSERT INTO t VALUES ('c')")), { savepoint: false });
      await writeTx(d, () => d.exec("INSERT INTO t VALUES ('d')"));
    }));
  assertEquals(kept, 2);
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["a", "b", "c", "d"]);
});

Deno.test("savepoint: false that fails after writing and is caught makes the transaction roll back", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  const rolled: string[] = [];
  const err = await assertRejects(() =>
    tx(db, async (d) => {
      d.exec("INSERT INTO t VALUES ('outer')");
      await tx(d, () => {
        afterRollback(d, () => rolled.push("inner"));
        d.exec("INSERT INTO t VALUES ('half')");
        throw new Error("inner");
      }, { savepoint: false }).catch(() => {});
    })
  );
  assertEquals(((err as Error).cause as Error).message, "inner");
  assertEquals(rolled, ["inner"]);
  assertEquals(db.prepare("SELECT v FROM t").all(), []);
});

Deno.test("savepoint: false that fails without writing, a refused INSERT, may be caught and committed", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT UNIQUE)");
  await tx(db, async (d) => {
    d.exec("INSERT INTO t VALUES ('a')");
    await assertRejects(() => tx(d, () => d.exec("INSERT INTO t VALUES ('a')"), { savepoint: false }));
    d.exec("INSERT INTO t VALUES ('b')");
  });
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["a", "b"]);
});

Deno.test("a savepoint inside a savepoint: false level still undoes alone what it catches", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  await tx(db, (d) =>
    tx(d, async () => {
      d.exec("INSERT INTO t VALUES ('a')");
      await assertRejects(() =>
        tx(d, () => {
          d.exec("INSERT INTO t VALUES ('undone')");
          throw new Error("x");
        }, { savepoint: true })
      );
    }, { savepoint: false }));
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["a"]);
});

Deno.test("savepoint: false: an uncaught failure rolls back only up to the closest savepoint", async () => {
  const db = openDb();
  db.exec("CREATE TABLE t (v TEXT)");
  await tx(db, async (d) => {
    d.exec("INSERT INTO t VALUES ('kept')");
    await assertRejects(() =>
      tx(d, () =>
        tx(d, () => {
          d.exec("INSERT INTO t VALUES ('gone')");
          throw new Error("x");
        }, { savepoint: false }))
    );
  });
  assertEquals(db.prepare("SELECT v FROM t").all().map((r) => r.v), ["kept"]);
});
