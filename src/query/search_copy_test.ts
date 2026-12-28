import { assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { defineCollection } from "../core/define.ts";
import { openDb } from "../core/db.ts";
import { registerCollections } from "../core/registry.ts";
import { createStore } from "../store/mod.ts";
import { configToSnapshot } from "../migrations/mod.ts";
import { ensureSearchIndexes } from "../migrations/search.ts";
import { dbWith } from "../testing/mod.ts";
import { searchTable } from "../schema/search.ts";

const sc_people = defineCollection({
  slug: "sc_people",
  fields: [{ name: "name", type: "text", searchable: true }],
});
registerCollections(sc_people);

Deno.test("searchable: a copy made with VACUUM INTO (a backup) keeps the index on the right rows", async () => {
  const db = await dbWith([sc_people]);
  ensureSearchIndexes(db, configToSnapshot([sc_people]));
  const people = createStore(db).collection(sc_people);
  const made = [];
  for (let i = 0; i < 40; i++) made.push(await people.create({ name: `person number ${i}` }));
  // Holes in the rowids: a copy that renumbered them would leave the index pointing at other rows.
  for (const r of made.slice(0, 20)) await people.delete(r.id);
  const file = await Deno.makeTempFile();
  await Deno.remove(file);
  try {
    db.prepare("VACUUM INTO ?").run(file);
    const copy = openDb(file);
    const find = (d: DatabaseSync) =>
      createStore(d).collection(sc_people).find({ where: { name: { like: "number 3" } } });
    assertEquals((await find(copy)).map((r) => r.name).sort(), (await find(db)).map((r) => r.name).sort());
    assertEquals((await find(copy)).length, 10);
    const hit = copy.prepare(
      `SELECT p.name FROM sc_people p WHERE p.rowid IN
        (SELECT rowid FROM "${searchTable("sc_people")}" WHERE "${searchTable("sc_people")}" MATCH '"r 3"')`,
    ).all();
    assertEquals(hit.length, 10);
    copy.close();
  } finally {
    await Deno.remove(file).catch(() => {});
  }
});
