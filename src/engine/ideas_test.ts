import { assertEquals, assertRejects } from "jsr:@std/assert@1";
import { createStore, defineCollection, registerCollections } from "../../mod.ts";
import { dbWith } from "../testing/mod.ts";

Deno.test("afterChange with fields: runs on create and only when a listed field changed", async () => {
  const seen: string[] = [];
  const c = defineCollection({
    slug: "ideia_a",
    fields: [{ name: "status", type: "text" }, { name: "obs", type: "text" }, { name: "meta", type: "json" }],
    hooks: {
      afterChange: [
        { fields: ["status", "meta"], run: ({ operation, doc }) => void seen.push(`${operation}:${doc.status}`) },
        ({ operation }) => void seen.push(`todo ${operation}`),
      ],
    },
  });
  registerCollections(c);
  const s = createStore(await dbWith([c])).collection("ideia_a");
  const d = await s.create({ status: "a", obs: "x", meta: { k: 1 } });
  await s.update(d.id, { obs: "y" });
  await s.update(d.id, { status: "a", obs: "z", meta: { k: 1 } });
  await s.update(d.id, { status: "b" });
  await s.update(d.id, { meta: { k: 2 } });
  assertEquals(seen, [
    "create:a",
    "todo create",
    "todo update",
    "todo update",
    "update:b",
    "todo update",
    "update:b",
    "todo update",
  ]);
});

Deno.test("beforeDelete gets the record; a throw keeps it", async () => {
  const seen: unknown[] = [];
  const c = defineCollection({
    slug: "ideia_b",
    fields: [{ name: "nome", type: "text" }],
    hooks: {
      beforeDelete: [({ id, doc }) => {
        seen.push([doc.id === id, doc.nome]);
        if (doc.nome === "fica") throw new Error("nao");
      }],
    },
  });
  registerCollections(c);
  const s = createStore(await dbWith([c])).collection("ideia_b");
  const a = await s.create({ nome: "sai" }), b = await s.create({ nome: "fica" });
  await s.delete(a.id);
  await assertRejects(() => s.delete(b.id));
  assertEquals(seen, [[true, "sai"], [true, "fica"]]);
  assertEquals((await s.find()).map((x) => x.nome), ["fica"]);
});
