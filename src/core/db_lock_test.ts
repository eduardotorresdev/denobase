import { assert, assertEquals } from "@std/assert";
import { openDb, tx } from "./db.ts";
import { Tracer } from "../telemetry/tracer.ts";
import { defaultSettings } from "../settings/defaults.ts";
import type { SpanRecord } from "../telemetry/span.ts";

function tracer() {
  const spans: SpanRecord[] = [];
  const cfg = { ...defaultSettings().traces, sampleRatio: 1, minDurationMs: 0 };
  return { t: new Tracer({ insertMany: (s) => void spans.push(...s) }, () => cfg), spans };
}

const txSpan = (spans: SpanRecord[]) => spans.find((s) => s.name === "db.transaction")!;

Deno.test("a write transaction records how long it waited for another connection's lock", async () => {
  const dir = await Deno.makeTempDir();
  const db = openDb(`${dir}/data.db`);
  db.exec("CREATE TABLE t (x)");
  // Another process holds the write lock for 400 ms.
  const holder = new Deno.Command(Deno.execPath(), {
    args: [
      "eval",
      `import { DatabaseSync } from "node:sqlite"; const d = new DatabaseSync(${JSON.stringify(`${dir}/data.db`)});
       d.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES (1)"); console.log("held");
       const u = performance.now() + 400; while (performance.now() < u) {} d.exec("COMMIT");`,
    ],
    stdout: "piped",
  }).spawn();
  const reader = holder.stdout.getReader();
  await reader.read();
  const { t, spans } = tracer();
  try {
    await t.span("POST /presenca", undefined, () => tx(db, (d) => void d.exec("INSERT INTO t VALUES (2)")));
    t.flush();
    const wait = Number(txSpan(spans).attributes["db.tx.lock_wait_ms"]);
    assert(wait >= 150 && wait < 5_000, `lock_wait_ms ${wait}`);
  } finally {
    reader.releaseLock();
    await holder.status;
    db.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a write transaction holding the lock over a second warns with the request or job that held it", async () => {
  const db = openDb(":memory:");
  db.exec("CREATE TABLE t (x)");
  const { t, spans } = tracer();
  const warned: string[] = [];
  const warn = console.warn;
  console.warn = (m: string) => void warned.push(m);
  try {
    await t.span("cron slow_job", undefined, async () => {
      await tx(db, async (d) => {
        d.exec("INSERT INTO t VALUES (1)");
        await new Promise((r) => setTimeout(r, 1_100));
      });
      await tx(db, (d) => void d.exec("INSERT INTO t VALUES (2)"));
    });
  } finally {
    console.warn = warn;
  }
  t.flush();
  const holds = spans.filter((s) => s.name === "db.transaction").map((s) => Number(s.attributes["db.tx.hold_ms"]));
  assert(holds[0] >= 1_000 && holds[1] < 1_000, `holds ${holds}`);
  assertEquals(warned.length, 1);
  assert(warned[0].includes("(cron slow_job)"), warned[0]);
});
