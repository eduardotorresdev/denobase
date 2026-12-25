import type { DatabaseSync } from "node:sqlite";
import type { Ctx } from "./app.ts";

/** Size in bytes of the main db file, or null for :memory: and whatever cannot be stat'ed (the path stays private). */
export function dbSizeBytes(db: DatabaseSync): number | null {
  return attempt(() => {
    const rows = db.prepare("PRAGMA database_list").all() as { name: string; file: string }[];
    const file = rows.find((r) => r.name === "main")?.file;
    return file ? Deno.statSync(file).size : null;
  }, null);
}

/** What `fn` reads from the host, or `fallback` without the permission or on a platform that lacks it. */
function attempt<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Host and process figures for the admin dashboard (Denobase-only; PB has none). */
export function statsPayload(ctx: Ctx) {
  const m = attempt(() => Deno.systemMemoryInfo(), null);
  const p = Deno.memoryUsage();
  return {
    hostname: attempt(() => Deno.hostname(), ""),
    os: Deno.build.os,
    arch: Deno.build.arch,
    deno: Deno.version.deno,
    uptimeSec: performance.now() / 1000,
    cpus: navigator.hardwareConcurrency,
    loadavg: attempt(() => Deno.loadavg(), []),
    memory: m && { total: m.total, free: m.free, available: m.available },
    process: { rss: p.rss, heapTotal: p.heapTotal, heapUsed: p.heapUsed },
    collections: ctx.collections.length,
    dbSizeBytes: dbSizeBytes(ctx.db),
  };
}
