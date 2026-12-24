import { assert, assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { openDb } from "../core/db.ts";
import setup from "./testdata/on_death.ts";

/**
 * onDeath across real processes: a worker of testdata/on_death_main.ts runs the jobs, this process enqueues and reads.
 * Each job of the setup ends in one way; t_obituary is the onDeath of them all.
 */
const MAIN = new URL("./testdata/on_death_main.ts", import.meta.url).pathname;

type Row = { id: string; status: string; errorCode: string; payload: string };

async function env() {
  const dir = await Deno.makeTempDir();
  const app = createApp({
    db: openDb(`${dir}/data.db`),
    auxDb: openDb(`${dir}/auxiliary.db`),
    role: "mcp",
    dataDir: dir,
  });
  await setup(app);
  const workers: Deno.ChildProcess[] = [];
  const row = (id: string) =>
    app.db.prepare(`SELECT id, status, errorCode, payload FROM _jobs WHERE id = ?`).get(id) as Row;
  return {
    app,
    row,
    worker(id: string) {
      const w = new Deno.Command(Deno.execPath(), {
        args: ["run", "-A", MAIN, "worker", "--db", `${dir}/data.db`, "--id", id],
        env: { DENOBASE_STOP_GRACE_MS: "500" },
        stdout: "null",
        stderr: "inherit",
      }).spawn();
      workers.push(w);
      return w;
    },
    obituaries: () =>
      (app.db.prepare(`SELECT payload FROM _jobs WHERE name = 't_obituary'`).all() as { payload: string }[])
        .map((r) => JSON.parse(r.payload)),
    async until(what: string, ok: () => boolean, ms = 60_000) {
      const end = Date.now() + ms;
      while (!ok()) {
        if (Date.now() > end) throw new Error(`timed out: ${what}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    async close() {
      for (const w of workers) {
        try {
          w.kill("SIGTERM");
        } catch { /* gone */ }
        await w.status;
      }
      await app.terminate();
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    },
  };
}

const opts = { sanitizeOps: false, sanitizeResources: false };

for (
  const [what, job, code] of [
    ["its process is killed", "t_dies", "crashed"],
    ["it blocks past its time", "t_stuck", "timeout"],
    ["it stops at its time, as asked", "t_obeys", "timeout"],
  ]
) {
  Deno.test(`onDeath: ${what}: enqueued once, with the payload and the dead job's id`, opts, async () => {
    const e = await env();
    try {
      e.worker("w1");
      const { id } = await e.app.queue.enqueue(job, { geracao: "g1" });
      await e.until("failed", () => e.row(id).status === "failed");
      assertEquals(e.row(id).errorCode, code);
      // Same transaction: whoever sees the failure sees the job it enqueued.
      assertEquals(e.obituaries(), [{ geracao: "g1", deadJob: id }]);
      await e.until("told", () => e.app.db.prepare(`SELECT 1 FROM t_told WHERE deadJob = ?`).get(id) !== undefined);
      assertEquals(e.obituaries().length, 1);
    } finally {
      await e.close();
    }
  });
}

Deno.test(
  "onDeath: its node vanished and the lease lapsed on the last try: enqueued once by another node",
  opts,
  async () => {
    const e = await env();
    try {
      const w1 = e.worker("w1");
      const { id } = await e.app.queue.enqueue("t_hangs", { geracao: "g1" });
      await e.until("running", () => e.row(id).status === "running");
      w1.kill("SIGKILL");
      await w1.status;
      e.worker("w2");
      e.worker("w3");
      await e.until("failed", () => e.row(id).status === "failed");
      assertEquals(e.row(id).errorCode, "lease_expired");
      await e.until("told", () => e.app.db.prepare(`SELECT 1 FROM t_told WHERE deadJob = ?`).get(id) !== undefined);
      assertEquals(e.obituaries(), [{ geracao: "g1", deadJob: id }]);
    } finally {
      await e.close();
    }
  },
);

Deno.test(
  "onDeath: not for an error of the handler, nor a success, nor a cancel, nor a death with tries left",
  opts,
  async () => {
    const e = await env();
    try {
      e.worker("w1");
      const threw = await e.app.queue.enqueue("t_throws", { geracao: "g1" });
      const done = await e.app.queue.enqueue("t_fine", { geracao: "g2" });
      const canceled = await e.app.queue.enqueue("t_waits", { geracao: "g3" });
      const again = await e.app.queue.enqueue("t_dies_once", { geracao: "g4" });
      await e.until("running", () => e.row(canceled.id).status === "running");
      await e.app.queue.cancel(canceled.id);
      await e.until(
        "all ended",
        () => [threw, done, canceled, again].every((j) => ["done", "failed", "canceled"].includes(e.row(j.id).status)),
      );
      assertEquals(
        [threw, done, canceled, again].map((j) => e.row(j.id).status),
        ["failed", "done", "canceled", "done"],
      );
      assertEquals(e.obituaries(), []);
      const tries = e.app.db.prepare(`SELECT attempts FROM _jobs WHERE id = ?`).get(again.id) as { attempts: number };
      assert(tries.attempts === 2, "t_dies_once died on its first try and ran again");
    } finally {
      await e.close();
    }
  },
);

for (const job of ["t_deaf_timeout", "t_deaf_lease"]) {
  Deno.test(`onDeath: not for a canceled job that never looked at the signal (${job})`, opts, async () => {
    const e = await env();
    try {
      const w1 = e.worker("w1");
      const { id } = await e.app.queue.enqueue(job, { geracao: "g1" });
      await e.until("running", () => e.row(id).status === "running");
      await e.app.queue.cancel(id);
      if (job === "t_deaf_lease") {
        w1.kill("SIGKILL");
        await w1.status;
        e.worker("w2");
      }
      // `canceled` from 0.9.0 on; what this test holds is that the end, whatever its name, tells nobody.
      await e.until("ended", () => !["pending", "running"].includes(e.row(id).status));
      assertEquals(e.obituaries(), []);
    } finally {
      await e.close();
    }
  });
}
