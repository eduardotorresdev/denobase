/** The _jobs protocol on its own: one connection, a pinned clock, no processes. */
import { assert, assertEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import {
  ack,
  cancelById,
  cancelByKey,
  claimable,
  claimById,
  type ClaimFilter,
  claimJob,
  claimLocked,
  Conflict,
  ensureJobsTable,
  fence,
  getJob,
  heartbeat,
  HISTORY_MAX,
  holdKey,
  insertJob,
  MAX_REQUEUES,
  nack,
  type NewJob,
  type Owner,
  queueStats,
  release,
  releaseKey,
  removeJob,
  requeue,
  retryJob,
  sweep,
} from "./table.ts";
import type { JobRow } from "./types.ts";

const T = 1_000_000;

function db(): DatabaseSync {
  const d = new DatabaseSync(":memory:");
  ensureJobsTable(d);
  return d;
}

const job = (o: Partial<NewJob> = {}): NewJob => ({
  queue: "normal",
  name: "j",
  runAt: T,
  maxAttempts: 3,
  backoffMs: 1_000,
  timeoutMs: 0,
  leaseMs: 10_000,
  ...o,
});

const take = (d: DatabaseSync, now = T, queue: "normal" | "heavy" = "normal", isolate = false) =>
  claimJob(d, { queue, names: ["j"], ...(queue === "normal" ? { isolate } : {}) }, "n1", now);
const own = (r: JobRow): Owner => ({ id: r.id, leaseId: r.leaseId! });
const out = { node: "n1", start: T };

Deno.test("claim takes the due job once, by priority; a future runAt and another queue wait", () => {
  const d = db();
  insertJob(d, job({ runAt: T + 5_000 }), T);
  const low = insertJob(d, job(), T).row;
  const high = insertJob(d, job({ priority: 5 }), T).row;
  insertJob(d, job({ queue: "heavy" }), T);
  assertEquals(take(d)!.id, high.id);
  assertEquals(take(d)!.id, low.id);
  assertEquals(take(d), null);
  const r = getJob(d, high.id)!;
  assertEquals([r.status, r.attempts, r.node, r.leaseUntil], ["running", 1, "n1", T + 10_000]);
});

Deno.test("dedupe keeps one pending or running job per key; a finished one frees it", () => {
  const d = db();
  const a = insertJob(d, job({ dedupe: "k" }), T);
  const b = insertJob(d, job({ dedupe: "k" }), T);
  assertEquals([a.created, b.created, b.row.id], [true, false, a.row.id]);
  const r = take(d)!;
  ack(d, own(r), out, T);
  assert(insertJob(d, job({ dedupe: "k" }), T).created);
});

Deno.test("heartbeat renews and reports a cancel; a stale lease token can renew, ack and fence nothing", () => {
  const d = db();
  insertJob(d, job(), T);
  const r = take(d)!;
  assertEquals(heartbeat(d, own(r), T + 5_000), { cancel: false });
  assertEquals(getJob(d, r.id)!.leaseUntil, T + 15_000);
  cancelById(d, r.id, T + 6_000);
  assertEquals(heartbeat(d, own(r), T + 6_000), { cancel: true });
  const stale = { id: r.id, leaseId: "other" };
  assertEquals(heartbeat(d, stale, T), null);
  assertEquals(ack(d, stale, out, T), false);
  assertEquals(fence(d, stale, T), false);
});

Deno.test("the fence renews a lapsed lease nobody took, and refuses once another run took it over", () => {
  const d = db();
  insertJob(d, job(), T);
  const r = take(d)!;
  assert(fence(d, own(r), T + 10_001 + 5_000));
  take(d, T + 60_000);
  assertEquals(fence(d, own(r), T + 60_001), false);
});

Deno.test("a lapsed lease is taken over as the next try, with the lost one on the history; on the last try it fails", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 2 }), T);
  const first = take(d)!;
  const second = take(d, T + 10_001)!;
  assertEquals([second.id, second.attempts], [first.id, 2]);
  assert(second.leaseId !== first.leaseId);
  assertEquals(getJob(d, first.id)!.history.map((h) => h.code), ["lease_expired"]);
  // The old owner's ack is refused.
  assertEquals(ack(d, own(first), out, T + 10_002), false);
  // The second try lapses too: no try left, the sweep fails it.
  assertEquals(take(d, T + 30_000), null);
  const end = getJob(d, first.id)!;
  assertEquals([end.status, end.errorCode], ["failed", "lease_expired"]);
});

Deno.test("nack retries after an exponential backoff, then fails with its history", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 2 }), T);
  const r1 = take(d)!;
  assert(nack(d, own(r1), "boom", "handler", out, T));
  const p = getJob(d, r1.id)!;
  assertEquals(p.status, "pending");
  assert(p.runAt >= T + 800 && p.runAt <= T + 1_200, String(p.runAt - T));
  assertEquals(take(d, T + 100), null);
  const r2 = take(d, T + 1_200)!;
  assert(nack(d, own(r2), "boom", "handler", out, T + 1_300));
  const f = getJob(d, r1.id)!;
  assertEquals([f.status, f.errorCode, f.history.map((h) => h.n)], ["failed", "handler", [1, 2]]);
});

Deno.test("requeue gives the try back and quarantines; past the cap it spends a try", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 2 }), T);
  for (let i = 0; i < MAX_REQUEUES; i++) {
    const r = take(d, T, "normal", i > 0)!;
    assert(requeue(d, own(r), "executor killed", out, T, true));
    const p = getJob(d, r.id)!;
    assertEquals([p.status, p.attempts, p.requeues, p.isolate], ["pending", 0, i + 1, true]);
  }
  // Quarantined: only a claim for isolated jobs takes it.
  assertEquals(take(d, T, "normal", false), null);
  const r = take(d, T, "normal", true)!;
  assert(requeue(d, own(r), "executor killed", out, T, true));
  const p = getJob(d, r.id)!;
  assertEquals([p.status, p.attempts, p.requeues], ["pending", 1, MAX_REQUEUES]);
});

Deno.test("release (an executor that never came up) spends no try and waits out the launch backoff", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 1 }), T);
  for (let i = 0; i < 5; i++) {
    const r = take(d, T + i * 2_000)!;
    assert(release(d, own(r), "Its executor did not start.", out, T + i * 2_000, 1_000));
    const p = getJob(d, r.id)!;
    assertEquals([p.status, p.attempts, p.requeues, p.runAt], ["pending", 0, 0, T + i * 2_000 + 1_000]);
  }
});

Deno.test("cancel: a waiting job is gone; a running one is flagged and frees its key", () => {
  const d = db();
  const a = insertJob(d, job({ dedupe: "a" }), T).row;
  cancelById(d, a.id, T);
  cancelById(d, a.id, T);
  assertEquals(getJob(d, a.id), null);
  insertJob(d, job({ dedupe: "k" }), T);
  const r = take(d)!;
  cancelByKey(d, "k", T);
  const c = getJob(d, r.id)!;
  assertEquals([c.status, c.cancel, c.dedupe], ["running", true, null]);
  assert(insertJob(d, job({ dedupe: "k" }), T).created);
  assertEquals(removeJob(d, r.id), "running");
  assert(nack(d, own(r), "Canceled.", "handler", out, T));
  const end = getJob(d, r.id)!;
  assertEquals([end.status, end.errorCode], ["canceled", "canceled_running"]);
  cancelById(d, r.id, T);
  assertEquals(getJob(d, r.id)!.status, "canceled");
});

Deno.test("canceling a running backup keeps its key, so a restore waits for it to end", () => {
  const d = db();
  insertJob(d, job({ dedupe: "backups" }), T);
  const r = take(d)!;
  cancelById(d, r.id, T);
  assertEquals(holdKey(d, "backups", "restore", "n1", 1_000, T), null);
  nack(d, own(r), "Canceled.", "canceled_running", out, T);
  assert(holdKey(d, "backups", "restore", "n1", 1_000, T));
});

Deno.test("a job enqueuing over its own key keeps running", () => {
  const d = db();
  insertJob(d, job({ dedupe: "k" }), T);
  const r = take(d)!;
  cancelByKey(d, "k", T, r.id);
  const c = getJob(d, r.id)!;
  assertEquals([c.status, c.cancel, c.dedupe], ["running", false, null]);
});

Deno.test("a canceled job never goes back to pending: nack, give-back, failed launch and lapsed lease", () => {
  const ways: ((d: DatabaseSync, o: Owner) => void)[] = [
    (d, o) => nack(d, o, "boom", "handler", out, T),
    (d, o) => requeue(d, o, "deploy", out, T, false, true),
    (d, o) => release(d, o, "broken setup", out, T, 0),
    (d) => assertEquals(take(d, T + 20_000), null),
  ];
  for (const way of ways) {
    const d = db();
    insertJob(d, job(), T);
    const r = take(d)!;
    cancelById(d, r.id, T);
    way(d, own(r));
    const end = getJob(d, r.id)!;
    assertEquals([end.status, end.errorCode], ["canceled", "canceled_running"]);
  }
});

Deno.test("onDeath gets the payload plus deadJob; a payload that is not an object goes whole", () => {
  for (const [payload, told] of [[{ a: 1 }, { a: 1 }], [[1, 2], { payload: [1, 2] }], [undefined, {}]]) {
    const d = db();
    insertJob(d, job({ maxAttempts: 1, payload }), T);
    const r = take(d)!;
    nack(d, own(r), "died", "crashed", out, T, { deaths: () => job({ name: "told" }) });
    const row = d.prepare(`SELECT payload FROM _jobs WHERE name = 'told'`).get() as { payload: string };
    assertEquals(JSON.parse(row.payload), { ...told as object, deadJob: r.id });
  }
});

Deno.test("retry starts a failed job over; a key taken meanwhile is a Conflict", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 1, dedupe: "k" }), T);
  const r = take(d)!;
  nack(d, own(r), "boom", "handler", out, T);
  insertJob(d, job({ dedupe: "k" }), T);
  assertThrows(() => retryJob(d, r.id, T), Conflict);
  d.exec(`DELETE FROM _jobs WHERE id <> '${r.id}'`);
  const p = retryJob(d, r.id, T)!;
  assertEquals([p.status, p.attempts, p.error], ["pending", 0, ""]);
});

Deno.test("a held key (the restore) blocks every job on it until released; nobody claims the holder", () => {
  const d = db();
  const h = holdKey(d, "backups", "__restore__", "n1", 60_000, T)!;
  assert(h);
  assertEquals(holdKey(d, "backups", "__restore__", "n2", 60_000, T), null);
  assertEquals(insertJob(d, job({ dedupe: "backups" }), T).created, false);
  assertEquals(claimJob(d, { queue: "normal", names: ["__restore__"], isolate: false }, "n2", T + 1), null);
  releaseKey(d, h.id, null, T);
  assert(insertJob(d, job({ dedupe: "backups" }), T).created);
});

Deno.test("claimById takes only that pending job", () => {
  const d = db();
  insertJob(d, job(), T);
  const b = insertJob(d, job(), T).row;
  assertEquals(claimById(d, b.id, "inline", T)!.id, b.id);
  assertEquals(claimById(d, b.id, "inline", T), null);
});

Deno.test("a clean stop gives the job back as `stopped`, never counted: four in a row spend no try", () => {
  const d = db();
  insertJob(d, job({ maxAttempts: 1 }), T);
  for (let i = 0; i < MAX_REQUEUES + 1; i++) {
    const r = take(d, T + i)!;
    assert(requeue(d, own(r), "The node stopped.", out, T + i, false, true));
  }
  const p = getJob(d, take(d, T + 10)!.id)!;
  // Still its first (and only) try, uncounted, after four deploys; no `crashed` in its history.
  assertEquals([p.status, p.attempts, p.requeues], ["running", 1, 0]);
  assertEquals(p.history.map((h) => h.code), ["stopped", "stopped", "stopped", "stopped"]);
});

Deno.test("history keeps the newest HISTORY_MAX attempts and counts the dropped ones", () => {
  const d = db();
  insertJob(d, job(), T);
  const stops = HISTORY_MAX + 7;
  for (let i = 0; i < stops; i++) assert(requeue(d, own(take(d, T + i)!), `stop ${i}`, out, T + i, false, true));
  const r = getJob(d, take(d, T + stops)!.id)!;
  assertEquals([r.history.length, r.historyDropped], [HISTORY_MAX, 7]);
  // The newest are the ones kept, in order.
  assertEquals([r.history[0].error, r.history.at(-1)!.error], ["stop 7", `stop ${stops - 1}`]);
});

/** The statements `fn` prepares whose text matches, each with its query plan. */
function plansOf(d: DatabaseSync, fn: () => void, match: RegExp): string[][] {
  const seen: string[] = [];
  const prepare = d.prepare.bind(d);
  d.prepare = (sql) => (seen.push(sql), prepare(sql));
  try {
    fn();
  } finally {
    d.prepare = prepare;
  }
  return seen.filter((sql) => match.test(sql))
    .map((sql) => prepare(`EXPLAIN QUERY PLAN ${sql}`).all().map((r) => String(r.detail)));
}

for (const stats of ["without planner stats", "with stats of a full queue"]) {
  Deno.test(`claim seeks the live jobs' partial indexes, in claim order, ${stats}`, () => {
    const d = db();
    // Something due, or the claim ends at its first look.
    for (let i = 0; i < 200; i++) insertJob(d, job({ queue: i % 2 ? "normal" : "heavy" }), T);
    if (stats.startsWith("with ")) d.exec("ANALYZE");
    const plans = plansOf(d, () => (take(d), take(d, T, "heavy")), /RETURNING \*/);
    assertEquals(plans.length, 2);
    for (const plan of plans) {
      const text = plan.join("\n");
      const reads = plan.filter((l) => /(SEARCH|SCAN) _jobs/.test(l));
      assert(reads.every((l) => l.startsWith("SEARCH")), text);
      assert(reads.some((l) => l.includes("_jobs_running (queue=? AND leaseUntil<?)")), text);
    }
    const [normal] = plans;
    assert(normal.some((l) => l.includes("_jobs_next (queue=? AND isolate=?)")), normal.join("\n"));
    // One sort, of the two branches' winners: the waiting jobs come out of the index already in order.
    assertEquals(normal.filter((l) => l.includes("TEMP B-TREE")).length, 1, normal.join("\n"));
  });
}

Deno.test("with nothing due, a claim takes no write lock and reads no job scheduled for later", () => {
  const d = db();
  for (let i = 0; i < 20; i++) insertJob(d, job({ runAt: T + 5_000 }), T);
  const exec = d.exec.bind(d);
  const seen: string[] = [];
  d.exec = (sql) => (seen.push(sql), exec(sql));
  const [plan] = plansOf(d, () => assertEquals(take(d), null), /AS yes/);
  assertEquals(seen.filter((sql) => /BEGIN/i.test(sql)), []);
  for (const seek of ["_jobs_due (queue=? AND runAt<?)", "_jobs_deadline (queue=?", "_jobs_running (queue=?"]) {
    assert(plan.some((l) => l.includes(seek)), plan.join("\n"));
  }
  d.exec = exec;
  assert(take(d, T + 5_000));
});

Deno.test("claimable tells what a claim would find: its names, its quarantine, its hour", () => {
  const d = db();
  const f: ClaimFilter = { queue: "normal", names: ["j"], isolate: false };
  insertJob(d, job({ name: "other" }), T);
  insertJob(d, job({ runAt: T + 5_000 }), T);
  insertJob(d, job({ expiresAt: T - 1 }), T);
  assertEquals(claimable(d, f, T), false);
  assertEquals(claimable(d, { ...f, names: [] }, T), false);
  assertEquals(claimable(d, f, T + 5_000), true);
  const r = take(d, T + 5_000)!;
  assertEquals(claimable(d, f, T + 5_000), false);
  // Its lease lapses: another try to run.
  assertEquals(claimable(d, f, T + 60_000), true);
  requeue(d, own(r), "crashed", out, T + 60_000, true);
  assertEquals([claimable(d, f, T + 60_000), claimable(d, { ...f, isolate: true }, T + 60_000)], [false, true]);
});

Deno.test("queueStats counts as one pass over the whole table would, and reads finished jobs by their time", () => {
  const d = db();
  const one = <V>(a: V[]) => a[Math.floor(Math.random() * a.length)];
  const insert = d.prepare(
    `INSERT INTO _jobs (id, queue, name, status, runAt, leaseUntil, finished, maxAttempts, backoffMs, timeoutMs,
       leaseMs, created, updated) VALUES (?, ?, 'j', ?, ?, ?, ?, 1, 0, 0, 0, 0, 0)`,
  );
  const now = 10_000_000;
  const count = (c: string, as: string) => `COALESCE(SUM(${c}), 0) AS ${as}`;
  const whole = d.prepare(
    `SELECT ${count("status = 'pending'", "pending")},
       ${count("status = 'pending' AND runAt <= :now", "due")},
       ${count("status = 'pending' AND runAt > :now", "scheduled")},
       ${count("status = 'running'", "running")},
       :now - MIN(CASE WHEN status = 'pending' AND runAt <= :now THEN runAt END) AS oldestPendingMs,
       ${count("status = 'running' AND leaseUntil < :now", "expiredLeases")},
       ${count("status = 'done' AND finished >= :now - 300000", "done5m")},
       ${count("status = 'failed' AND finished >= :now - 300000", "failed5m")},
       ${count("status = 'done' AND finished >= :now - 3600000", "done1h")},
       ${count("status = 'failed' AND finished >= :now - 3600000", "failed1h")}
     FROM _jobs WHERE queue = :queue`,
  );
  const check = () => {
    const got = queueStats(d, now);
    // As text: the order of the keys is part of the answer.
    for (const queue of ["normal", "heavy"]) {
      assertEquals(JSON.stringify(got[queue]), JSON.stringify(whole.get({ now, queue })));
    }
  };
  check();
  for (let i = 0; i < 600; i++) {
    const status = one(["pending", "running", "done", "failed", "canceled"]);
    const live = status === "pending" || status === "running";
    insert.run(
      `s${i}`,
      one(["normal", "heavy"]),
      status,
      now + one([-9_000, -1, 0, 1, 9_000]),
      status === "running" ? now + one([-1, 0, 1]) : null,
      live ? null : now - one([0, 299_999, 300_000, 300_001, 3_600_000, 3_600_001]),
    );
  }
  check();
  const [plan] = plansOf(d, () => queueStats(d, now), /oldestPendingMs/);
  assert(plan.some((l) => l.includes("_jobs_finished (status=? AND finished>?)")), plan.join("\n"));
});

Deno.test("claim picks the same job as the single OR query it replaced, in random queues", () => {
  const d = db();
  const one = <V>(a: V[]) => a[Math.floor(Math.random() * a.length)];
  const insert = d.prepare(
    `INSERT INTO _jobs (id, queue, name, status, priority, runAt, expiresAt, leaseUntil, isolate, maxAttempts, attempts,
       backoffMs, timeoutMs, leaseMs, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, 0, 1000, 0, 0)`,
  );
  const before = (iso: string) =>
    d.prepare(
      `SELECT id FROM _jobs WHERE queue = ? AND name IN ('j', 'k')${iso}
       AND (expiresAt IS NULL OR expiresAt > ? OR status = 'running')
       AND ((status = 'pending' AND runAt <= ?) OR (status = 'running' AND leaseUntil < ?))
       ORDER BY priority DESC, runAt LIMIT 1`,
    );
  let taken = 0;
  for (let round = 0; round < 2_000; round++) {
    d.exec("BEGIN");
    for (let i = 0; i < 8; i++) {
      // runAt ends in i: no two rows tie, a tie has no defined winner.
      insert.run(
        `r${i}`,
        one(["normal", "heavy"]),
        one(["j", "k", "other"]),
        one(["pending", "running", "done", "failed"]),
        one([0, 1]),
        T + one([-9, -8, -7, -6, -5, -4, -3, 5]) * 1000 + i,
        one([null, T - 1, T, T + 1]),
        one([null, T - 1, T, T + 1]),
        one([0, 1]),
        one([1, 3]),
      );
    }
    const queue = one(["normal", "heavy"] as const);
    const isolate = one([false, true]);
    sweep(d, queue, T);
    const iso = queue === "normal" ? ` AND isolate = ${isolate ? 1 : 0}` : "";
    const expected = before(iso).get(queue, T, T, T)?.id ?? null;
    const got = claimLocked(d, { queue, names: ["j", "k"], isolate }, "n1", T)?.id ?? null;
    assertEquals(got, expected, `round ${round}`);
    if (got) taken++;
    d.exec("ROLLBACK");
  }
  assert(taken > 300, `the random queues barely had anything to claim: ${taken}`);
});
