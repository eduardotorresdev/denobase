/** retention.keepDone: only the newest done jobs of the queue stay, and the crons page does not miss the others. */
import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { superusers } from "../core/superusers.ts";
import { dbWith, tokenFor } from "../testing/mod.ts";
import { enqueueDue } from "./scheduler.ts";
import { ack, cancelById, claimJob, ensureJobsTable, goodSlot, insertJob, nack, type NewJob } from "./table.ts";
import { lastRun } from "../../ui/src/cron.js";

Deno.env.set("BCRYPT_COST", "4");

const T = 10_000_000;
const MIN = 60_000;

const job = (o: Partial<NewJob> = {}): NewJob => ({
  queue: "normal",
  name: "j",
  runAt: 0,
  maxAttempts: 1,
  backoffMs: 0,
  timeoutMs: 0,
  leaseMs: 10_000,
  ...o,
});

function db(): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  ensureJobsTable(d);
  return d;
}

/** A finished row, as ack or nack would leave it. */
function finished(d: DatabaseSync, at: number, status = "done", o: Partial<NewJob> = {}): string {
  const { row } = insertJob(d, job(o), at);
  d.prepare("UPDATE _jobs SET status = ?, finished = ? WHERE id = ?").run(status, at, row.id);
  return row.id;
}

/** Claims one job and acks it at now. */
function runOne(d: DatabaseSync, now = T, keepDone: number | undefined = 20): boolean {
  insertJob(d, job(), now);
  const r = claimJob(d, { queue: "normal", names: ["j"] }, "n1", now)!;
  return ack(d, { id: r.id, leaseId: r.leaseId! }, null, { node: "n1", start: now }, now, keepDone);
}

const ids = (d: DatabaseSync, status = "done") =>
  (d.prepare("SELECT id FROM _jobs WHERE status = ? ORDER BY finished DESC").all(status) as { id: string }[])
    .map((r) => r.id);

Deno.test("the next ack leaves the 20 newest done jobs of the whole queue, itself included", () => {
  const d = db();
  const old = Array.from({ length: 30 }, (_, i) => finished(d, T - 10 * MIN + i, "done", { name: `n${i % 3}` }));
  runOne(d);
  const left = ids(d);
  assertEquals(left.length, 20);
  assertEquals(left.slice(1), old.toReversed().slice(0, 19));
});

Deno.test("failed and canceled jobs neither count nor go; a job with an idem stays and is not run twice", () => {
  const d = db();
  const kept = finished(d, T - 20 * MIN, "done", { idem: "once" });
  for (let i = 0; i < 25; i++) finished(d, T - 10 * MIN, i % 2 ? "failed" : "canceled");
  for (let i = 0; i < 25; i++) finished(d, T - 5 * MIN + i);
  runOne(d);
  assertEquals([ids(d).length, ids(d, "failed").length + ids(d, "canceled").length], [21, 25]);
  assert(ids(d).includes(kept));
  const again = insertJob(d, job({ idem: "once" }), T);
  assertEquals([again.created, again.row.id], [false, kept]);
});

Deno.test("an ack from a lost lease marks nothing and drops nothing", () => {
  const d = db();
  for (let i = 0; i < 25; i++) finished(d, T - 5 * MIN);
  const { row } = insertJob(d, job(), T);
  assertEquals(ack(d, { id: row.id, leaseId: "gone" }, null, { node: "n1", start: T }, T, 20), false);
  assertEquals(ids(d).length, 25);
});

Deno.test("a done job younger than a minute stays, whatever finished after it", () => {
  const d = db();
  const waited = finished(d, T - 30_000);
  for (let i = 0; i < 25; i++) runOne(d, T - 29_000 + i);
  assert(ids(d).includes(waited));
});

Deno.test("a backlog goes 500 at a time", () => {
  const d = db();
  for (let i = 0; i < 1_200; i++) finished(d, T - 10 * MIN + i);
  const left = [1, 2, 3].map(() => (runOne(d), ids(d).length));
  assertEquals(left, [701, 202, 20]);
});

Deno.test("the delete walks _jobs_finished, with no sort of its own", () => {
  const d = db();
  const plan = d.prepare(
    `EXPLAIN QUERY PLAN DELETE FROM _jobs WHERE id IN (
       SELECT id FROM _jobs WHERE status = 'done' AND idem IS NULL ORDER BY finished DESC LIMIT 500 OFFSET ?)
     AND finished < ?`,
  ).all(20, T).map((r) => String(r.detail)).join("\n");
  assert(plan.includes("_jobs_finished (status=?)"), plan);
  assert(!plan.includes("TEMP B-TREE"), plan);
});

Deno.test("a well-run schedule does not fire again in the same minute once its row is gone", () => {
  const d = db();
  const defs = [{ id: "every", expression: "* * * * *", job: "j" }];
  const now = Date.UTC(2026, 0, 1, 12, 0);
  const tick = () => enqueueDue(d, defs, now, "UTC", () => job(), (fn) => fn()).length;
  assertEquals(tick(), 1);
  d.exec("DELETE FROM _jobs");
  // The slot alone says nothing about how it went.
  assertEquals([tick(), goodSlot(d, "every")], [0, null]);
});

const MINUTELY = [{ id: "c", expression: "* * * * *", job: "j" }];
const due = (d: DatabaseSync, at: number) => enqueueDue(d, MINUTELY, at, "UTC", () => job(), (fn) => fn());
const claim = (d: DatabaseSync, at: number) => claimJob(d, { queue: "normal", names: ["j"] }, "n1", at)!;
/** Claims the next job and ends it, keeping no done row but those the grace holds. */
function end(d: DatabaseSync, at: number, ok = true) {
  const r = claim(d, at);
  const o = { id: r.id, leaseId: r.leaseId! }, out = { node: "n1", start: at };
  if (ok) ack(d, o, null, out, at, 0);
  else nack(d, o, "x", "handler", out, at, { final: true });
}
const byHand = (d: DatabaseSync, at: number) => insertJob(d, job({ schedule: "c", dedupe: "cron:c" }), at);
/** Another job ending past the grace: it drops what finished before. */
const sweep = (d: DatabaseSync, at: number) => (insertJob(d, job(), at), end(d, at));

Deno.test("crons: cured by hand stays good once the row is gone; failing again shows failed", () => {
  const d = db();
  due(d, T);
  end(d, T, false);
  byHand(d, T + MIN);
  end(d, T + MIN);
  sweep(d, T + 5 * MIN);
  assertEquals(goodSlot(d, "c"), T + MIN);
  due(d, T + 6 * MIN);
  assertEquals(goodSlot(d, "c"), T + MIN);
  end(d, T + 6 * MIN, false);
  assertEquals(goodSlot(d, "c"), null);
});

Deno.test("crons: a canceled run after a failure does not show good", () => {
  const d = db();
  due(d, T);
  end(d, T, false);
  const [p] = due(d, T + MIN);
  cancelById(d, p.id, T + MIN + 1);
  assertEquals(goodSlot(d, "c"), null);
});

Deno.test("crons: run by hand before the first slot, the row born then does not fire late", () => {
  const d = db();
  const at = Date.UTC(2026, 0, 1, 22, 0);
  byHand(d, at);
  end(d, at);
  sweep(d, at + 5 * MIN);
  assertEquals(goodSlot(d, "c"), at);
  const daily = [{ id: "c", expression: "0 6 * * *", job: "j" }];
  const tick = (t: number) => enqueueDue(d, daily, t, "UTC", () => job(), (fn) => fn()).length;
  const six = Date.UTC(2026, 0, 2, 6, 0);
  assertEquals([tick(six - MIN), tick(six), tick(six + MIN)], [0, 1, 0]);
});

Deno.test("an existing database gains lastGood once, keeping lastSlot", () => {
  const d = db();
  d.exec("ALTER TABLE _queue_schedules DROP COLUMN lastGood");
  d.exec("INSERT INTO _queue_schedules (id, lastSlot) VALUES ('c', 7)");
  ensureJobsTable(d);
  ensureJobsTable(d);
  assertEquals({ ...d.prepare("SELECT * FROM _queue_schedules").get() }, { id: "c", lastSlot: 7, lastGood: 0 });
});

Deno.test("crons page: cured, failed, canceled after a failure, pending, running", () => {
  const row = (status: string, at: number) => ({ status, created: at, finished: status === "pending" ? null : at });
  const shown = (jobs: ReturnType<typeof row>[], goodAt: number | null) => lastRun({ jobs, goodAt })?.status;
  const old = row("failed", T - MIN);
  assertEquals([
    shown([old], T),
    shown([row("failed", T)], null),
    shown([row("canceled", T), old], null),
    shown([row("canceled", T + MIN), old], T),
    shown([row("pending", T), old], T),
    shown([row("running", T), old], T),
    shown([], T),
  ], ["done", "failed", "canceled", "canceled", "pending", "running", "done"]);
});

async function cronApp(keepDone: number | undefined) {
  const app = createApp({
    db: await dbWith([superusers]),
    mailer: new MemoryMailer(),
    queue: keepDone === undefined ? undefined : { retention: { keepDone } },
  });
  const su = await app.store.collection(superusers).create(
    { email: "su@x.io", password: "12345678", passwordConfirm: "12345678" } as never,
  );
  const token = await tokenFor(app.db, "_superusers", su);
  const get = async (path: string) =>
    await (await app.http.request(path, { headers: { Authorization: token } })).json();
  return { app, get };
}

Deno.test("crons: an old failure it recovered from shows good; a last run that failed shows failed", async () => {
  for (const keepDone of [0, undefined]) {
    const { app, get } = await cronApp(keepDone);
    const now = Date.now();
    for (const id of ["cured", "broken", "busy"]) {
      app.queue.schedule(id, "0 0 1 1 *", id);
      finished(app.db, now - 3_600_000, "failed", { schedule: id });
    }
    // cured and busy had a good run after the failure, already dropped; broken's is older than it.
    const slot = app.db.prepare("INSERT INTO _queue_schedules (id, lastGood) VALUES (?, ?)");
    slot.run("cured", now - 2 * MIN);
    slot.run("broken", now - 2 * 3_600_000);
    slot.run("busy", now - 2 * MIN);
    insertJob(app.db, job({ schedule: "busy", runAt: now + 3_600_000 }), now);
    const crons = (await get("/api/_denobase/jobs")).crons as {
      id: string;
      last: { status: string; at: string };
      runs24h: number | null;
    }[];
    const of = (id: string) => crons.find((c) => c.id === id)!;
    const rows = keepDone === undefined;
    assertEquals(
      ["cured", "broken", "busy"].map((id) => of(id).last.status),
      [rows ? "error" : "ok", "error", rows ? "error" : "ok"],
    );
    assertEquals(of("broken").runs24h === null, !rows);
    const schedules = (await get("/api/queue/schedules")) as { id: string; goodAt: number | null }[];
    const good = (Array.isArray(schedules) ? schedules : (schedules as { items: typeof schedules }).items)
      .filter((s) => s.goodAt !== null).map((s) => s.id);
    assertEquals(good.sort(), rows ? [] : ["busy", "cured"]);
    const text = JSON.stringify(await get("/api/_denobase/attention"));
    assertEquals(/of \d+ runs? in 24h/.test(text), rows, text);
    app.queue.close();
    await app.terminate();
  }
});
