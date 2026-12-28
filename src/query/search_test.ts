import { assert, assertEquals } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { foldText, openDb, tx } from "../core/db.ts";
import { registerCollections } from "../core/registry.ts";
import type { CollectionConfig, Field } from "../core/types.ts";
import { find, makeReq } from "../engine/mod.ts";
import { configToSnapshot, diff, type Migration, replay, up } from "../migrations/mod.ts";
import { ensureSearchIndexes } from "../migrations/search.ts";
import { MARK, searchTable } from "../schema/search.ts";
import { createStore } from "../store/mod.ts";
import { dbWith } from "../testing/mod.ts";
import { searchOf, trigramMatch } from "./search.ts";

const open = { read: () => true, create: () => true, update: () => true, delete: () => true };
const fields = (searchable: boolean): Field[] => [
  { name: "note", type: "text", ...(searchable ? { searchable } : {}) },
  { name: "mail", type: "email", ...(searchable ? { searchable } : {}) },
  { name: "n", type: "number" },
];
/** The same collection with and without the index: every answer must be the same. */
const se_indexed: CollectionConfig = { slug: "se_indexed", fields: fields(true), access: open };
const se_plain: CollectionConfig = { slug: "se_plain", fields: fields(false), access: open };
registerCollections(se_indexed, se_plain);

const TEXTS = [
  "Ação de formatação",
  "acao simples",
  "AÇÃO GRITADA",
  "decomposed a\u0303o e\u0301",
  "100% literal_under\\score",
  "100 percent literal under score",
  "quotes \"in\" the 'text'",
  "µ-service and ſtrange",
  "K (Kelvin) and Å (angstrom)",
  "Ἀθῆναι ΣΟΦΟΣ",
  "Tiếng Việt number",
  "漢字かな number",
  "❤️ love ⚠️ number",
  "emoji 😀 number 777",
  "İstanbul number",
  "line one\nline two\ttab",
  "] ^ - [brackets]",
  `${MARK} private`,
  "ab",
  "",
  null,
];
const TERMS = [
  "acao",
  "AÇÃO",
  "ação",
  "aco",
  "number",
  "NUMBER 777",
  "ber 7",
  "ao",
  "a",
  "",
  "100%",
  "1%literal",
  "literal_under",
  "literal\\_under",
  "under\\\\score",
  "%num%ber%",
  '"in"',
  "'text'",
  "service",
  "µ-ser",
  "strange",
  "kelvin",
  "angstrom",
  "istanbul",
  "tieng viet",
  "漢字か",
  "σοφος",
  "❤️ love",
  "one\nline",
  "] ^ -",
  "[bra",
  "a\u0303o",
  "zzz",
  "private",
  "@example",
  "\\",
  "abc\\",
];

async function seeded() {
  const db = await dbWith([se_indexed, se_plain]);
  const store = createStore(db);
  let n = 0;
  for (const note of TEXTS) {
    n++;
    for (const c of ["se_indexed", "se_plain"]) {
      await store.collection(c).create({ id: `row${String(n).padStart(12, "0")}`, note, mail: `u${n}@example.com`, n });
    }
  }
  return { db, store };
}

Deno.test("~ and like answer the same with the index as without it, in every place a term can be", async () => {
  const { db, store } = await seeded();
  const both = async (what: string, ask: (collection: string) => Promise<string[]>) => {
    const plain = await ask("se_plain");
    assertEquals(await ask("se_indexed"), plain, what);
    return plain.length;
  };
  const compare = async (when: string) => {
    let matched = 0;
    for (const term of TERMS) {
      // PB's own escape of a quote inside a quoted value.
      const v = `'${term.replaceAll("'", "\\'")}'`;
      for (
        const filter of [
          `note ~ ${v}`,
          `note !~ ${v}`,
          `note ?~ ${v}`,
          `note ~ ${v} || n > 18`,
          `n > 3 && (note ~ ${v} || mail ~ ${v})`,
          `note ~ ${v} && note !~ 'number'`,
          `note:lower ~ ${v}`,
        ]
      ) {
        matched += await both(`${when}: ${filter}`, async (collection) => {
          const a = { collection, req: makeReq(store), overrideAccess: true, filter, perPage: 100 };
          // A term ending in a backslash leaves the quoted text open: refused, with or without the index.
          const r = await find(a).catch(() => null);
          if (!r) return ["refused"];
          return r.items.map((d) => d.id).sort();
        });
      }
      const where = { note: { like: term } };
      for (const w of [where, { note: { not_like: term } }, { or: [where, { n: { equals: 2 } }] }]) {
        await both(`${when}: ${JSON.stringify(w)}`, async (c) => {
          const ids = (await store.collection(c).find({ where: w })).map((d) => d.id);
          assertEquals(await store.collection(c).count({ where: w }), ids.length);
          return ids.sort();
        });
      }
    }
    assert(matched > 0);
  };
  await compare("created");
  for (const c of ["se_indexed", "se_plain"]) {
    const rows = store.collection(c);
    await rows.update("row000000000001", { note: "now another number" });
    await rows.update("row000000000002", { n: 99 });
    await rows.updateMany([3, 4, 5].map((n) => ({ id: `row00000000000${n}`, data: { note: `ação em lote ${n}` } })));
    await rows.delete("row000000000014");
    await tx(db, async () => {
      await rows.create({ note: "never number committed" });
      throw new Error("undo");
    }).catch(() => {});
  }
  await compare("changed");
});

Deno.test("the index narrows only what it can, and only when it is there", async () => {
  const { db } = await seeded();
  const [note, , n] = se_indexed.fields;
  const search = searchOf(db);
  assertEquals(search(se_indexed, note, "%777%")?.table, searchTable("se_indexed"));
  assertEquals(search(se_indexed, note, "%77%"), undefined);
  assertEquals(search(se_indexed, n, "%777%"), undefined);
  assertEquals(search(se_plain, se_plain.fields[0], "%777%"), undefined);
  // Declared searchable, migration not run: the query falls back to the scan.
  const bare = await dbWith([{ ...se_indexed, fields: fields(false) }]);
  assertEquals(searchOf(bare)(se_indexed, note, "%777%"), undefined);
  assertEquals(await createStore(bare).collection("se_indexed").count({ where: { note: { like: "number" } } }), 0);
});

Deno.test("trigramMatch reads the pattern as LIKE does", () => {
  const or = ` OR "${MARK}"`;
  assertEquals(trigramMatch("%Ação%"), `("aca" AND "cao")${or}`);
  assertEquals(trigramMatch("%abc%xyz_q%"), `("abc" AND "xyz")${or}`);
  assertEquals(trigramMatch("%a\\_b\\%%"), `("a_b" AND "_b%")${or}`);
  assertEquals(trigramMatch('%a"b%'), `("a""b")${or}`);
  // A stretch stops at what the index may fold in another way.
  assertEquals(trigramMatch("%abσcde%"), `("cde")${or}`);
  for (const p of ["%ab%", "%a%b%c%", "%漢字か%", "%", ""]) assertEquals(trigramMatch(p), undefined);
});

Deno.test("the index folds like fold() for the characters it does not mark", () => {
  const db = openDb();
  const slug = "t";
  db.exec(`CREATE TABLE ${slug} (id TEXT PRIMARY KEY NOT NULL, note TEXT)`);
  ensureSearchIndexes(db, configToSnapshot([{ slug, fields: [{ name: "note", type: "text", searchable: true }] }]));
  const insert = db.prepare(`INSERT INTO ${slug} (rowid, id, note) VALUES (?, ?, ?)`);
  db.exec("BEGIN");
  for (let cp = 1; cp < 0x20000; cp++) {
    if (cp < 0xd800 || cp > 0xdfff) insert.run(cp, String(cp), `x${String.fromCodePoint(cp)}y`);
  }
  db.exec("COMMIT");
  db.exec(`CREATE VIRTUAL TABLE vocab USING fts5vocab(${searchTable(slug)}, 'instance')`);
  const wrong: string[] = [];
  let marked = 0;
  for (const { doc, term } of db.prepare("SELECT doc, term FROM vocab").all()) {
    if (term === MARK) marked++;
    else if (term !== foldText(`x${String.fromCodePoint(Number(doc))}y`)) wrong.push(`${doc}: ${term}`);
  }
  assertEquals(wrong, []);
  // Plain text is indexed as it is; whole scripts the two could fold apart are not.
  assert(marked > 0x20000 / 2 && marked < 0x20000 - 5000, `${marked} marked`);
});

const rows = (db: DatabaseSync, table: string, term: string) =>
  db.prepare(
    `SELECT id FROM ${table} WHERE rowid IN (SELECT rowid FROM _${table}_fts WHERE _${table}_fts MATCH ?) ORDER BY id`,
  ).all(trigramMatch(`%${term}%`)!).map((r) => r.id);
const objects = (db: DatabaseSync) =>
  db.prepare(`SELECT name FROM sqlite_master WHERE name GLOB '_*_fts*' ORDER BY name`).all().map((r) => String(r.name));

Deno.test("the migration diff creates, rebuilds, moves and drops the index with the field, table and slug", async () => {
  const db = openDb();
  const ms: Migration[] = [];
  const to = async (cs: CollectionConfig[], renames: Record<string, string> = {}) => {
    ms.push({
      id: String(ms.length + 1),
      parents: ms.length ? [String(ms.length)] : [],
      ops: diff(replay(ms), configToSnapshot(cs), renames),
    });
    await up(db, ms);
  };
  const doc = (slug: string, searchable: boolean, extra: Field[] = []): CollectionConfig => ({
    slug,
    fields: [{ name: "note", type: "text", ...(searchable ? { searchable } : {}) }, ...extra],
  });
  const old: Field = { name: "old", type: "text" };
  await to([doc("docs", false, [old])]);
  const add = (table: string, id: string, note: string) =>
    db.prepare(`INSERT INTO ${table} (id, note) VALUES (?, ?)`).run(id, note);
  for (const id of ["a", "b", "c"]) add("docs", id, `first ${id}`);
  db.exec("DELETE FROM docs WHERE id = 'a'");
  assertEquals(objects(db), []);

  // Turned on over rows that exist.
  await to([doc("docs", true, [old])]);
  assertEquals(rows(db, "docs", "first"), ["b", "c"]);

  // A rebuild (dropped column) gives the rows new rowids and drops the triggers.
  await to([doc("docs", true)]);
  add("docs", "d", "first d");
  assertEquals(rows(db, "docs", "first"), ["b", "c", "d"]);
  assertEquals(rows(db, "docs", "irst b"), ["b"]);

  await to([doc("papers", true)], { papers: "docs" });
  db.exec("UPDATE papers SET note = 'second' WHERE id = 'b'");
  assertEquals([rows(db, "papers", "first"), rows(db, "papers", "second")], [["c", "d"], ["b"]]);
  assert(objects(db).every((n) => n.startsWith("_papers_fts")));

  await to([doc("papers", true, [{ name: "title", type: "text", searchable: true }])]);
  db.exec("UPDATE papers SET title = 'heading' WHERE id = 'c'");
  assertEquals([rows(db, "papers", "heading"), rows(db, "papers", "first")], [["c"], ["c", "d"]]);

  await to([doc("papers", false)]);
  assertEquals(objects(db), []);
  await to([doc("papers", true)]);
  await to([]);
  assertEquals(objects(db), []);
  db.close();
});

Deno.test("up puts back an index something else removed; a boot with nothing to do writes nothing", async () => {
  const db = await dbWith([se_indexed]);
  db.exec(`INSERT INTO se_indexed (id, created, updated, note) VALUES ('a', '', '', 'some number')`);
  const ms: Migration[] = [{ id: "schema", parents: [], ops: diff({}, configToSnapshot([se_indexed])) }];
  const changes = () => db.prepare("SELECT total_changes() AS n").get()!.n;
  const before = changes();
  await up(db, ms);
  assertEquals(changes(), before);
  db.exec(`DROP TRIGGER "_se_indexed_fts_au"`);
  db.exec(`UPDATE se_indexed SET note = 'other words'`);
  assertEquals(searchOf(db)(se_indexed, se_indexed.fields[0], "%words%"), undefined);
  await up(db, ms);
  assertEquals(rows(db, "se_indexed", "words"), ["a"]);
});

Deno.test("a connection without fold() writes an indexed table; VACUUM keeps the index right", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const db = await dbWith([se_indexed], openDb(`${dir}/data.db`));
    // The sqlite3 shell, a script: no function of ours registered.
    const plain = new DatabaseSync(`${dir}/data.db`);
    const add = plain.prepare(`INSERT INTO se_indexed (id, created, updated, note) VALUES (?, '', '', ?)`);
    for (let i = 0; i < 30; i++) add.run(`r${i}`, i % 2 ? `ação ${i}` : `число ${i}`);
    plain.exec(`UPDATE se_indexed SET note = 'número novo' WHERE id = 'r1'; DELETE FROM se_indexed WHERE id < 'r2'`);
    plain.exec("VACUUM");
    plain.close();
    const count = (like: string) => createStore(db).collection("se_indexed").count({ where: { note: { like } } });
    const real = (term: string) =>
      Number(db.prepare(`SELECT COUNT(*) AS n FROM se_indexed WHERE fold(note) LIKE ?`).get(`%${term}%`)!.n);
    assert(real("acao") > 0);
    assertEquals([await count("ação"), await count("число")], [real("acao"), real("число")]);
    assertEquals(rows(db, "se_indexed", "acao 21").includes("r21"), true);
    db.close();
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
