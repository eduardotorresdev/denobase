import { assertEquals } from "jsr:@std/assert@1";
import { ApiError, createApp, defineCollection, registerCollections } from "../../mod.ts";
import { collectSpans, dbWith } from "../testing/mod.ts";

Deno.test("expand: a related record whose hook throws is omitted alone, the page still answers", async () => {
  const p = defineCollection({
    slug: "exp_err_p",
    fields: [{ name: "nome", type: "text" }],
    access: { read: () => true },
    hooks: {
      afterRead: [({ doc }) => {
        if (doc.nome === "bad") throw new TypeError("hook bug");
      }],
    },
  });
  const f = defineCollection({
    slug: "exp_err_f",
    fields: [{ name: "p", type: "relationship", relationTo: "exp_err_p" }],
    access: { read: () => true },
  });
  registerCollections(p, f);
  const db = await dbWith([p, f]);
  const app = createApp({ db, adminUiDir: false, mcp: { enabled: false } });
  for (const [i, nome] of ["good", "bad"].entries()) {
    db.prepare("INSERT INTO exp_err_p (id, created, updated, nome) VALUES (?, '', '', ?)").run(`p${i}`, nome);
    db.prepare("INSERT INTO exp_err_f (id, created, updated, p) VALUES (?, '', '', ?)").run(`f${i}`, `p${i}`);
  }
  const res = await app.http.request("/api/collections/exp_err_f/records?expand=p&sort=id");
  assertEquals(res.status, 200);
  const { items } = await res.json();
  assertEquals(items.map((x: { expand?: { p: { nome: string } } }) => x.expand?.p.nome), ["good", undefined]);
});

Deno.test("expand: a hook's bug is reported once per relation, a refusal is not", async () => {
  let thrown: () => Error = () => new TypeError("hook bug");
  const p = defineCollection({
    slug: "exp_log_p",
    fields: [{ name: "nome", type: "text" }],
    access: { read: () => true },
    hooks: {
      afterRead: [() => {
        throw thrown();
      }],
    },
  });
  const f = defineCollection({
    slug: "exp_log_f",
    fields: [{ name: "p", type: "relationship", relationTo: "exp_log_p" }],
    access: { read: () => true },
  });
  registerCollections(p, f);
  const db = await dbWith([p, f]);
  const app = createApp({ db, adminUiDir: false, mcp: { enabled: false } });
  for (const i of [0, 1]) {
    db.prepare("INSERT INTO exp_log_p (id, created, updated, nome) VALUES (?, '', '', 'x')").run(`p${i}`);
    db.prepare("INSERT INTO exp_log_f (id, created, updated, p) VALUES (?, '', '', ?)").run(`f${i}`, `p${i}`);
  }
  const trace = collectSpans(app);
  const list = async () => {
    const lines: unknown[][] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void lines.push(a);
    try {
      const res = await app.http.request("/api/collections/exp_log_f/records?expand=p");
      assertEquals([res.status, (await res.json()).items.length], [200, 2]);
    } finally {
      console.error = real;
    }
    return lines;
  };
  const lines = await list();
  assertEquals(lines.length, 1);
  assertEquals([String(lines[0][0]).includes("exp_log_f.p"), (lines[0][1] as Error).message], [true, "hook bug"]);
  const messages = trace.spans().flatMap((s) => s.events).map((e) => e.attributes?.["exception.message"]);
  assertEquals(messages.includes("hook bug"), true);

  thrown = () => new ApiError(404, "gone");
  assertEquals(await list(), []);
});
