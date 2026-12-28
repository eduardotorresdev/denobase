import { assert, assertEquals, assertRejects } from "@std/assert";
import { BcryptThread, runBcrypt } from "./bcrypt_thread.ts";
import { dummyHash, hashPassword, verifyPassword } from "./password.ts";
import { ApiError } from "../core/errors.ts";

/** A worker made of `body`, for what the real one never does. */
const fake = (body: string) => new URL(`data:application/javascript,${encodeURIComponent(body)}`);
const SILENT = fake("self.onmessage = () => {};");
const ECHO = fake("self.onmessage = (e) => self.postMessage({ id: e.data.id, ok: true, value: e.data.job.op });");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const hash = (plain: string) => ({ op: "hash", plain, cost: 4 }) as const;
const compare = (plain: string, h: string) => ({ op: "compare", plain, hash: h }) as const;

Deno.test("password thread: hashes and compares like the main thread, on one worker", async () => {
  const t = new BcryptThread();
  try {
    assertEquals([t.running, t.spawned], [false, 0]);
    const h = await t.run(hash("password123")) as string;
    assertEquals(await runBcrypt(compare("password123", h)), true);
    const [right, wrong] = await Promise.all([t.run(compare("password123", h)), t.run(compare("nope", h))]);
    assertEquals([right, wrong, t.spawned], [true, false, 1]);
    // An error of the job itself is the job's: the worker goes on.
    await assertRejects(() => t.run({ op: "compare", plain: "x", hash: null as unknown as string }));
    assertEquals([await t.run(compare("password123", h)), t.spawned], [true, 1]);
  } finally {
    t.close();
  }
});

Deno.test("password thread: an idle worker is stopped, the next password starts another", async () => {
  const t = new BcryptThread({ worker: ECHO, idleMs: 20 });
  try {
    await t.run(hash("a"));
    assert(t.running);
    for (let i = 0; i < 100 && t.running; i++) await wait(10);
    assert(!t.running);
    await t.run(hash("a"));
    assertEquals(t.spawned, 2);
  } finally {
    t.close();
  }
});

Deno.test("password thread: past the queue limit a job answers 429; closing finishes what was waiting", async () => {
  const h = await hashPassword("secret12", 4);
  const t = new BcryptThread({ worker: SILENT, maxWaiting: 2 });
  const taken = [t.run(compare("secret12", h)), t.run(compare("other", h)), t.run(compare("secret12", h))];
  const e = await assertRejects(() => t.run(compare("secret12", h)), ApiError);
  assertEquals(e.toJSON(), { status: 429, message: "Too Many Requests.", data: {} });
  t.close();
  assertEquals(await Promise.all(taken), [true, false, true]);
});

Deno.test("password thread: a hash goes ahead of the compares waiting", async () => {
  const t = new BcryptThread({ worker: ECHO });
  const order: string[] = [];
  const run = (name: string, job: Parameters<BcryptThread["run"]>[0]) => t.run(job).then(() => order.push(name));
  try {
    await Promise.all([
      run("running", compare("", "")),
      run("login", compare("", "")),
      run("hash 1", hash("")),
      run("hash 2", hash("")),
    ]);
    assertEquals(order, ["running", "hash 1", "hash 2", "login"]);
  } finally {
    t.close();
  }
});

Deno.test("password thread: a worker that crashes, hangs or never loads does not hang or fail a login", async () => {
  const h = await hashPassword("secret12", 4);
  const twice = async (t: BcryptThread) => {
    try {
      return [...await Promise.all([t.run(compare("secret12", h)), t.run(compare("no", h))]), t.spawned];
    } finally {
      t.close();
    }
  };
  const crash = fake("self.onmessage = () => { throw new Error('boom'); };");
  assertEquals(await twice(new BcryptThread({ worker: crash })), [true, false, 1]);
  assertEquals(await twice(new BcryptThread({ worker: SILENT, timeoutMs: 50 })), [true, false, 1]);
  assertEquals(await twice(new BcryptThread({ worker: fake("throw new Error('no start');") })), [true, false, 1]);
});

Deno.test("password thread: a worker that worked and then crashed is replaced", async () => {
  const h = await hashPassword("secret12", 4);
  const body = `let n = 0; self.onmessage = (e) => {
    if (n++) throw new Error("boom");
    self.postMessage({ id: e.data.id, ok: true, value: "first" });
  };`;
  const t = new BcryptThread({ worker: fake(body) });
  try {
    assertEquals(await t.run(hash("x")), "first");
    // The job it died with finishes on the main thread, the next one goes to a new worker.
    assertEquals(await t.run(compare("secret12", h)), true);
    assertEquals([await t.run(hash("x")), t.spawned], ["first", 2]);
  } finally {
    t.close();
  }
});

Deno.test("passwords: what is no hash matches nothing, and the dummy hash is one hash that nothing matches", async () => {
  Deno.env.set("BCRYPT_COST", "4");
  assertEquals(await verifyPassword("", ""), false);
  assertEquals(await verifyPassword("x", "x".repeat(60)), false);
  assertEquals(await verifyPassword("x", undefined as unknown as string), false);
  const d = await dummyHash();
  assertEquals([d.length, await dummyHash()], [60, d]);
  assertEquals(await verifyPassword("password123", d), false);
});
