/** Prints how many MB of anonymous memory 100k polls of the outbox cost; its own process, so nothing else counts. */
import { openDb } from "../../core/db.ts";
import { ensureNodeTables, eventsAfter } from "../nodes.ts";

const anonMb = () => Number(Deno.readTextFileSync("/proc/self/status").match(/RssAnon:\s+(\d+)/)![1]) / 1024;

const aux = openDb(Deno.args[0]);
ensureNodeTables(aux);
eventsAfter(aux, 0);
const before = anonMb();
let max = before;
for (let i = 1; i <= 100_000; i++) {
  eventsAfter(aux, i);
  if (i % 2_000) continue;
  await new Promise((r) => setTimeout(r, 0));
  max = Math.max(max, anonMb());
}
aux.close();
console.log(Math.round(max - before));
