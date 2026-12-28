import { assertEquals } from "jsr:@std/assert@1";
import { createApp, defineCollection, registerCollections } from "../../mod.ts";
import { dbWith } from "../testing/mod.ts";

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
