/** Extracts argv[0] into argv[1] and prints the peak RSS growth in MiB: its own process, so only this is measured. */
import { extract } from "../archive.ts";

const base = Deno.memoryUsage().rss;
let peak = base;
const probe = setInterval(() => (peak = Math.max(peak, Deno.memoryUsage().rss)), 5);
await extract(Deno.args[0], Deno.args[1]);
clearInterval(probe);
console.log(Math.round((Math.max(peak, Deno.memoryUsage().rss) - base) / 2 ** 20));
