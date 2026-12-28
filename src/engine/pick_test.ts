import { assertEquals, assertThrows } from "@std/assert";
import { createApp, defineCollection, registerCollections } from "../../mod.ts";
import { ApiError } from "../core/errors.ts";
import { dbWith } from "../testing/mod.ts";
import { excerpt } from "./excerpt.ts";
import { parsePick, pickFields } from "./pick.ts";

const pick = (v: unknown, fields: string) => pickFields(v, parsePick(fields));

Deno.test("excerpt: PB's own cases", () => {
  const html = ` <script>var a = 123;</script>   <p>Hello</p><div id="test_id">t   est<b>12
	3</b><span>456</span></div><span>word <b>7</b> 89<span>!<b>?</b><b> a </b><b>b </b>c</span>#<h1>title</h1>`;
  const plain = "Hello t est12 3456 word 7 89!? a b c# title";
  assertEquals([excerpt(html, 2, false), excerpt(html, 2, true)], ["He", "He..."]);
  for (const max of [plain.length, plain.length + 5]) {
    assertEquals([excerpt(html, max, false), excerpt(html, max, true)], [plain, plain]);
  }
  assertEquals([excerpt("аб\nв ", 4, true), excerpt("аб\nв ", 3, true)], ["аб в", "аб..."]);
});

Deno.test("excerpt: text, entities, blocks, elements left out and broken html", () => {
  const cases: [string, string][] = [
    ["a < b &c", "a < b &c"],
    ["a<br>b<hr>c", "ab c"],
    ["&nbsp;a&amp;b &hellip; &notit; &#8212;&copy &#150;", "a&b … ¬it; —© –"],
    ["<title>x</title>y", "y"],
    ["y<title>x</title>z", "y x z"],
    ["<div><dialog>a</div>b", "b"],
    ["<form>a<form>b</form>c</form>d", "cd"],
    ["<table><tr><td>a<td>b</table>c", "a b c"],
    ["a<!-- x > --> b<script>if(a<b)</script>c", "a bc"],
    ["<svg><style>a</style><path/></svg>z", "z"],
    ["<a title='>'>x</a><a href=y", "x"],
    ["", ""],
  ];
  for (const [html, text] of cases) assertEquals(excerpt(html, 50, false), text, html);
});

Deno.test("fields: paths, wildcards and excerpt as PB's picker", () => {
  const rel = { id: "456", title: "<p>rel_title</p>", sub: { id: "789", title: "sub_title" } };
  const v = { id: "123", title: "lorem", rel };
  assertEquals(pick(v, "*:excerpt(2),rel.title:excerpt(3, true)"), {
    id: "12",
    title: "lo",
    rel: { title: "rel..." },
  });
  assertEquals(pick(v, "id,rel.*,rel.sub.id"), { id: "123", rel: { ...rel, sub: { id: "789" } } });
  assertEquals(pick(v, " , "), v);
  assertEquals(pick(v, "missing,toString"), {});
  assertEquals(pick([{ a: 1, b: 2 }], "a:excerpt(1)"), [{ a: 1 }]);
  assertEquals(pick({ a: ["x"] }, "a.b"), { a: ["x"] });
});

Deno.test("fields: a modifier PB refuses is its generic 400", () => {
  for (const f of ["a:excerpt", "a:excerpt()", "a:excerpt(0)", "a:excerpt(x)", "a:excerpt(1,2,3)", "a:nope(1)", "a:"]) {
    assertEquals((assertThrows(() => parsePick(f)) as ApiError).status, 400, f);
  }
  assertThrows(() => parsePick("a:excerpt(1"), ApiError);
  parsePick("a:excerpt(1,something)");
});

Deno.test("GET ?fields with excerpt: list, view, expand, and a bad modifier on an empty page", async () => {
  const post = defineCollection({
    slug: "pk_post",
    fields: [{ name: "nome", type: "text" }, { name: "parent", type: "relationship", relationTo: "pk_post" }],
    access: { read: () => true },
  });
  registerCollections(post);
  const app = createApp({ db: await dbWith([post]), adminUiDir: false, mcp: { enabled: false } });
  const get = async (path: string) => {
    const r = await app.http.request(`/api/collections/pk_post/records${path}`);
    return { status: r.status, body: await r.json() };
  };
  const bad = await get("?fields=nome:excerpt");
  assertEquals([bad.status, bad.body.message], [400, "Something went wrong while processing your request."]);
  const a = await app.store.collection("pk_post").create({ nome: "<b>Hello</b> world" });
  const b = await app.store.collection("pk_post").create({ nome: "short", parent: a.id });
  const short = await get("?sort=nome&fields=id,nome:excerpt(5,true)");
  assertEquals(short.body.items, [{ id: a.id, nome: "Hello..." }, { id: b.id, nome: "short" }]);
  const one = await get(`/${b.id}?expand=parent&fields=nome,expand.parent.nome:excerpt(3)`);
  assertEquals(one.body, { nome: "short", expand: { parent: { nome: "Hel" } } });
});
