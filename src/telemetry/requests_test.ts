import { assertEquals } from "@std/assert";
import { openDb } from "../core/db.ts";
import { RequestStats } from "./requests.ts";

Deno.test("request stats: a flush the busy db refused keeps its counts for the next one", () => {
  const db = openDb(":memory:");
  const stats = new RequestStats(db);
  const at = new Date("2026-12-14T18:00:08Z");
  // The hour already has a row: the retry must not add it twice.
  for (let i = 0; i < 10; i++) stats.record(200, 10, false, at);
  stats.flush();
  stats.record(200, 10, false, at);
  stats.record(500, 5100, false, at);
  const prepare = db.prepare.bind(db);
  let busy = true;
  db.prepare = ((sql: string) => {
    if (busy && sql.includes("INSERT INTO _requests_minutely")) throw new Error("database is locked");
    return prepare(sql);
  }) as typeof db.prepare;
  const error = console.error;
  console.error = () => {};
  try {
    stats.flush();
  } finally {
    console.error = error;
  }
  busy = false;
  stats.flush();
  const row = db.prepare(`SELECT total, e5xx FROM _requests_hourly`).get() as { total: number; e5xx: number };
  assertEquals([row.total, row.e5xx], [12, 1]);
});
