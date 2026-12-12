import { assertEquals } from "@std/assert";
import { BUSY_TIMEOUT_MS, openDb } from "../../core/db.ts";
import { withBootBusyTimeout } from "./serve.ts";

const busyTimeout = (db: ReturnType<typeof openDb>) =>
  (db.prepare("PRAGMA busy_timeout").get() as { timeout: number }).timeout;

Deno.test("serve's boot writes wait out a lock held past the usual busy_timeout (the old process on a deploy)", async () => {
  const path = `${await Deno.makeTempDir()}/data.db`;
  const db = openDb(path);
  db.exec("CREATE TABLE t (n INTEGER)");
  // The old process, on another thread: holds the write lock longer than BUSY_TIMEOUT_MS, then lets go.
  const holdMs = BUSY_TIMEOUT_MS + 1000;
  const old = new Worker(
    URL.createObjectURL(
      new Blob([
        `import { DatabaseSync } from "node:sqlite";
        const db = new DatabaseSync(${JSON.stringify(path)});
        db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES (0);");
        postMessage("held");
        setTimeout(() => { db.exec("COMMIT"); db.close(); postMessage("released"); }, ${holdMs});`,
      ], { type: "application/javascript" }),
    ),
    { type: "module" },
  );
  const messages: string[] = [];
  const released = new Promise<void>((r) =>
    old.onmessage = (e) => (messages.push(e.data), e.data === "released" && r())
  );
  while (!messages.includes("held")) await new Promise((r) => setTimeout(r, 10));
  const t0 = performance.now();
  await withBootBusyTimeout([db], () => {
    // A synchronous write blocks this thread while it waits, as the boot's migrations do.
    db.exec("INSERT INTO t VALUES (1)");
    return Promise.resolve();
  });
  assertEquals(performance.now() - t0 > BUSY_TIMEOUT_MS, true);
  assertEquals((db.prepare("SELECT count(*) AS n FROM t").get() as { n: number }).n, 2);
  // Back to the usual timeout before the server listens.
  assertEquals(busyTimeout(db), BUSY_TIMEOUT_MS);
  await released;
  old.terminate();
  db.close();
});
