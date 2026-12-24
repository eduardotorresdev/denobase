import { assert, assertEquals, assertRejects } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { unzipSync } from "fflate";
import { Backups } from "./mod.ts";
import { readAll } from "../files/storage.ts";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import { holdKey } from "../queue/table.ts";
import { writeMarker } from "../queue/restore_marker.ts";
import { activeBackup, createBackup } from "./ops.ts";
import { BACKUPS_KEY, MANUAL_BACKUP, RESTORE_JOB } from "./auto.ts";

Deno.test("create on file dbs streams the zip: the loop keeps ticking while it runs", async () => {
  const dir = await Deno.makeTempDir();
  const db = new DatabaseSync(`${dir}/data.db`);
  const aux = new DatabaseSync(`${dir}/auxiliary.db`);
  try {
    db.exec(`PRAGMA journal_mode = WAL; CREATE TABLE t (v TEXT)`);
    aux.exec(`PRAGMA journal_mode = WAL`);
    const ins = db.prepare(`INSERT INTO t VALUES (?)`);
    db.exec("BEGIN");
    for (let i = 0; i < 20_000; i++) ins.run(crypto.randomUUID().repeat(4));
    db.exec("COMMIT");
    await Deno.mkdir(`${dir}/storage`);
    await Deno.writeTextFile(`${dir}/storage/f.txt`, "hi");

    const backups = new Backups(dir, db, aux, () => {});
    let ticks = 0;
    const timer = setInterval(() => ticks++, 1);
    await backups.create("b.zip");
    clearInterval(timer);
    assert(ticks > 0, "the event loop was blocked for the whole backup");

    const zip = unzipSync(await readAll((await backups.get("b.zip"))!.body));
    assertEquals(Object.keys(zip).sort(), ["data.db", "storage/f.txt"]);
  } finally {
    db.close();
    aux.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a restore row whose process died frees the backups key; a live one keeps it (B5)", async () => {
  const dir = await Deno.makeTempDir();
  const app = createApp({ db: openDb(":memory:"), dataDir: dir });
  try {
    const old = Date.now() - 60_000;
    const held = holdKey(app.db, BACKUPS_KEY, RESTORE_JOB, "gone", 6 * 3_600_000, old)!;
    // Its marker still beats: the restore is alive.
    writeMarker(dir, { key: "b.zip", owner: "gone", pid: 1, host: "x", started: old, beat: Date.now() });
    assertEquals(activeBackup(app.queue)?.id, held.id);
    // The marker stopped beating (or is gone): the key is free again.
    writeMarker(dir, { key: "b.zip", owner: "gone", pid: 1, host: "x", started: old, beat: old });
    assertEquals(activeBackup(app.queue), null);
    assertEquals(app.queue.get(held.id)!.status, "failed");
  } finally {
    await app.terminate();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a manual backup runs no job: one at a time, the zip ready on return, a dead server's hold freed", async () => {
  const dir = await Deno.makeTempDir();
  const app = createApp({ db: openDb(`${dir}/data.db`), auxDb: openDb(`${dir}/auxiliary.db`), dataDir: dir });
  try {
    const first = createBackup(app.queue, app.backups!, "a.zip");
    await assertRejects(() => createBackup(app.queue, app.backups!, "b.zip"), Error, "another backup/restore");
    await first;
    assert(await app.backups!.exists("a.zip"));
    assertEquals(app.queue.list({}).items.map((j) => [j.name, j.status]), [[MANUAL_BACKUP, "done"]]);
    // What a server that died mid-backup leaves: a hold nobody renews.
    const held = holdKey(app.db, BACKUPS_KEY, MANUAL_BACKUP, "gone", 30_000, Date.now() - 60_000, { key: "c.zip" })!;
    assertEquals(activeBackup(app.queue), null);
    assertEquals(app.queue.get(held.id)!.status, "failed");
  } finally {
    await app.terminate();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a failed manual backup cannot be retried, so the next backup still runs", async () => {
  const dir = await Deno.makeTempDir();
  const app = createApp({ db: openDb(`${dir}/data.db`), auxDb: openDb(`${dir}/auxiliary.db`), dataDir: dir });
  try {
    const failing = { create: () => Promise.reject(new Error("disk full")) } as unknown as Backups;
    await assertRejects(() => createBackup(app.queue, failing, "a.zip"), Error, "Failed to create backup.");
    const [job] = app.queue.list({}).items;
    assertEquals([job.name, job.status], [MANUAL_BACKUP, "failed"]);
    await assertRejects(() => app.queue.retry(job.id), Error, "cannot be retried");
    await createBackup(app.queue, app.backups!, "b.zip");
    assert(await app.backups!.exists("b.zip"));
  } finally {
    await app.terminate();
    await Deno.remove(dir, { recursive: true });
  }
});
