import { assert, assertEquals } from "@std/assert";
import { Proc } from "./supervisor.ts";
import { encode, type FromExecutor } from "./protocol.ts";

const PROTOCOL = JSON.stringify(new URL("./protocol.ts", import.meta.url).href);
const DONE: FromExecutor = { t: "done", id: "j", leaseId: "l", ok: true, result: null };

/**
 * Runs a fake executor (`body` after it sends ready) and returns how it ended (exit code, or the signal) and what the
 * supervisor had read by the time `exited` resolved.
 */
async function exitAndReports(body: string): Promise<[number | string, string[]]> {
  const file = await Deno.makeTempFile({ suffix: ".ts" });
  await Deno.writeTextFile(
    file,
    `import { encode } from ${PROTOCOL};
     const raw = (s) => { const b = new TextEncoder().encode(s); for (let o = 0; o < b.length;) o += Deno.stdout.writeSync(b.subarray(o)); };
     const out = (m) => raw(encode(m));
     const done = ${JSON.stringify(DONE)};
     out({ t: "ready", catalog: [] });
     ${body}
     Deno.exit(0);`,
  );
  try {
    const got: FromExecutor[] = [];
    const p = new Proc({ cmd: Deno.execPath(), prefix: [], env: {} }, ["run", "-A", file], (m) => got.push(m));
    await p.ready;
    const status = await p.exited;
    return [status.signal ?? status.code, got.map((m) => m.t)];
  } finally {
    await Deno.remove(file);
  }
}

Deno.test("an executor that reports and exits 0: its job is done even when the exit arrives before the report", async () => {
  // The report is written by a grandchild sharing its stdout, 300 ms after the executor exited: the exit status is in
  // before the report, the order that marked the 14/12 09:00 backup "died (exit code 0)" with its zip whole.
  const late = `setTimeout(() => Deno.stdout.writeSync(new TextEncoder().encode(${
    JSON.stringify(encode(DONE))
  })), 300);`;
  const grandchild = `new Deno.Command(Deno.execPath(), { args: ["eval", ${
    JSON.stringify(late)
  }], stdout: "inherit" }).spawn();`;
  assertEquals(await exitAndReports(grandchild), [0, ["done"]]);
});

Deno.test("an executor that exits without reporting: its exit (code or signal) is handled at once", async () => {
  const t0 = Date.now();
  assertEquals(await exitAndReports(`Deno.exit(3);`), [3, []]);
  assertEquals(await exitAndReports(`Deno.kill(Deno.pid, "SIGKILL");`), ["SIGKILL", []]);
  assert(Date.now() - t0 < 10_000);
});

Deno.test("a job's stdout write without a newline does not swallow the report glued after it", async () => {
  assertEquals(await exitAndReports(`raw("progress 99%"); out(done);`), [0, ["done"]]);
});

Deno.test("an unreadable protocol line is skipped; the reports after it still count", async () => {
  assertEquals(await exitAndReports(`raw("\\u001edbq {broken\\n"); out(done);`), [0, ["done"]]);
});
