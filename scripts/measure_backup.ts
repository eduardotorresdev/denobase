/**
 * Peak memory of a manual backup (the zip in a thread of the serve's process), over a COPY of a pb_data:
 *
 *   deno run -A scripts/measure_backup.ts <copy of pb_data>
 *
 * The limit is 3 GB for the whole container. `rss` is this process, its threads included; `container peak` is the
 * cgroup's high water mark (page cache included), printed where there is one: run it in a container of its own.
 */
import { Backups } from "../src/backups/mod.ts";
import { openDb } from "../src/core/db.ts";

const dir = Deno.args[0];
if (!dir) throw new Error("usage: measure_backup.ts <copy of pb_data>");
const db = openDb(`${dir}/data.db`), aux = openDb(`${dir}/auxiliary.db`);
const backups = new Backups(dir, db, aux, () => {});
const mb = (bytes: number) => `${Math.round(bytes / 2 ** 20)} MB`;

const before = Deno.memoryUsage().rss;
let peak = before;
const sample = setInterval(() => peak = Math.max(peak, Deno.memoryUsage().rss), 50);
const key = `measure_${Date.now()}.zip`;
const start = performance.now();
try {
  await backups.create(key);
} finally {
  clearInterval(sample);
}
const seconds = ((performance.now() - start) / 1000).toFixed(1);
const size = (await backups.list()).find((b) => b.key === key)?.size ?? 0;
await backups.delete(key);
const cgroup = await Deno.readTextFile("/sys/fs/cgroup/memory.peak").catch(() => "");
console.log(`data.db ${mb((await Deno.stat(`${dir}/data.db`)).size)}, zip ${mb(size)}, ${seconds} s`);
console.log(`rss before ${mb(before)}, peak ${mb(peak)}`);
if (cgroup) console.log(`container peak ${mb(Number(cgroup))}`);
db.close();
aux.close();
