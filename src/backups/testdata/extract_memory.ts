/**
 * Extracts argv[0] into argv[1] and prints the peak RSS growth in MiB: its own process, so only this is measured.
 * argv[2] is extracted first, out of the measure: a cold heap grows some 50 MiB more before it levels off.
 */
import { extract } from "../archive.ts";

const [zip, out, warmUp] = Deno.args;
await extract(warmUp, `${out}-warm`);
const base = Deno.memoryUsage().rss;
let peak = base;
const probe = setInterval(() => (peak = Math.max(peak, Deno.memoryUsage().rss)), 5);
await extract(zip, out);
clearInterval(probe);
console.log(Math.round((Math.max(peak, Deno.memoryUsage().rss) - base) / 2 ** 20));
