import { assertEquals } from "@std/assert";
import { createApp } from "../app.ts";
import { MemoryMailer } from "../auth/mailer.ts";
import { superusers } from "../core/superusers.ts";
import { tx } from "../core/db.ts";
import { dbWith } from "../testing/mod.ts";
import { currentJob } from "./context.ts";

Deno.test("inline queue: a job enqueued by a job runs under its own lease", async () => {
  const app = createApp({ db: await dbWith([superusers]), mailer: new MemoryMailer(), adminUiDir: false });
  const ran: string[] = [];
  const run = async () => {
    // The fence of a job's transaction refuses it once the lease in its context is over.
    await tx(app.db, () => void ran.push(currentJob()!.job.name));
  };
  app.queue.define("inner", async () => {
    await new Promise((r) => setTimeout(r, 5));
    await run();
  });
  app.queue.define("outer", async () => {
    await app.queue.enqueue("inner");
    await run();
  });
  await app.queue.enqueue("outer");
  await app.queue.drain();
  assertEquals(ran.toSorted(), ["inner", "outer"]);
  assertEquals(app.queue.list({}).items.map((j) => j.status), ["done", "done"]);
  await app.terminate();
});
