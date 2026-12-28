import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { Logs } from "./mod.ts";
import { stamp } from "../core/time.ts";

function logsAt(rows: [Date, number, Record<string, unknown>][]): Logs {
  const logs = new Logs(new DatabaseSync(":memory:"));
  const ins = logs.db.prepare(
    `INSERT INTO _logs (id, level, message, data, created, updated) VALUES (?, ?, '', ?, ?, ?)`,
  );
  rows.forEach(([at, level, data], i) => ins.run(`l${i}`, level, JSON.stringify(data), stamp(at), stamp(at)));
  return logs;
}

Deno.test("logs: a created filter uses an index, not a table scan", () => {
  const logs = logsAt([]);
  const plan = logs.db.prepare("EXPLAIN QUERY PLAN SELECT id FROM _logs WHERE created >= ?").all("x")
    .map((r) => String((r as { detail: string }).detail)).join(" ");
  assertEquals(/idx_logs_created/.test(plan), true, plan);
});

Deno.test("logs: hourly gives stats and its errors-only stats in one answer, filtered alike", () => {
  const at = (h: number, m: number) => new Date(Date.UTC(2026, 0, 1, h, m));
  const logs = logsAt([
    [at(10, 0), 0, { status: 200 }],
    [at(10, 30), 0, { status: 404 }], // failed by its status alone
    [at(10, 59), 8, {}], // and by its level alone
    [at(12, 0), 4, { status: 200 }],
  ]);
  assertEquals(logs.hourly(), [
    { date: "2026-01-01 10:00:00.000Z", total: 3, errors: 2 },
    { date: "2026-01-01 12:00:00.000Z", total: 1, errors: 0 },
  ]);
  const errors = "(level>=8||data.status>=400)";
  for (const filter of [undefined, "level>=4", "data.status=404", "data.status=999"]) {
    const failed = new Map(
      logs.stats([filter, errors].filter(Boolean).join("&&")).map((r) => [r.date, r.total]),
    );
    assertEquals(
      logs.hourly(filter),
      logs.stats(filter).map((r) => ({ ...r, errors: failed.get(r.date) ?? 0 })),
      filter,
    );
  }
});
