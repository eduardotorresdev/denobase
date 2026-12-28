import { assertEquals } from "jsr:@std/assert@1";
import { createApp, defineCollection, registerCollections } from "../../mod.ts";
import type { CollectionConfig } from "../core/types.ts";
import { dbWith } from "../testing/mod.ts";
import { find, makeReq } from "./mod.ts";
import { idsPointingAt } from "../store/sqlite.ts";

const ok = { read: () => true };
const text = { name: "nome", type: "text" } as const;
const user = defineCollection({
  slug: "xp_user",
  fields: [text, { name: "friend", type: "relationship", relationTo: "xp_user" }],
  access: ok,
});
const profile = defineCollection({
  slug: "xp_profile",
  fields: [text, { name: "user", type: "relationship", relationTo: "xp_user" }],
  indexes: [{ fields: ["user"], unique: true }],
  access: ok,
});
// List rule open, view rule narrower: an expand answers by the view rule.
const task = defineCollection({
  slug: "xp_task",
  fields: [text, { name: "user", type: "relationship", relationTo: "xp_user" }],
  access: { read: ({ id }) => (id ? { nome: { not_equals: "hidden" } } : true) },
});
const team = defineCollection({
  slug: "xp_team",
  fields: [text, { name: "users", type: "relationship", relationTo: "xp_user", hasMany: true }],
  access: ok,
});
const all = [user, profile, task, team];

async function setup() {
  registerCollections(...all);
  const db = await dbWith(all);
  const app = createApp({ db, adminUiDir: false, mcp: { enabled: false } });
  const add = async (c: string, data: Record<string, unknown>) => (await app.store.collection(c).create(data)).id;
  const a = await add("xp_user", { nome: "a" });
  const b = await add("xp_user", { nome: "b", friend: a });
  await app.store.collection("xp_user").update(a, { friend: b });
  await add("xp_profile", { nome: "pa", user: a });
  for (const [nome, u] of [["t1", a], ["hidden", a], ["t2", b], ["t3", a]]) await add("xp_task", { nome, user: u });
  await add("xp_team", { nome: "both", users: [a, b] });
  await add("xp_team", { nome: "only b", users: [b] });
  const list = async (expand: string) => {
    const r = await app.http.request(`/api/collections/xp_user/records?sort=nome&expand=${expand}`);
    // deno-lint-ignore no-explicit-any
    return (await r.json()).items.map((i: any) => i.expand);
  };
  return { app, db, a, b, list };
}
// deno-lint-ignore no-explicit-any
const names = (v: any) => (Array.isArray(v) ? v.map((x) => x.nome) : v?.nome);

Deno.test("expand: back relations answer as PB, single, list and unique, through the view rule", async () => {
  const { list } = await setup();
  const [a, b] = await list("xp_task_via_user,xp_team_via_users,xp_profile_via_user");
  assertEquals([names(a.xp_task_via_user), names(b.xp_task_via_user)], [["t1", "t3"], ["t2"]]);
  assertEquals([names(a.xp_team_via_users), names(b.xp_team_via_users)], [["both"], ["both", "only b"]]);
  assertEquals([names(a.xp_profile_via_user), names(b.xp_profile_via_user)], ["pa", undefined]);
});

Deno.test("expand: nested through a back relation, and what is no relation is ignored", async () => {
  const { list } = await setup();
  const [a] = await list("xp_task_via_user.user.friend, nome,xp_task_via_nome,nope_via_user");
  assertEquals(Object.keys(a), ["xp_task_via_user"]);
  // deno-lint-ignore no-explicit-any
  assertEquals(a.xp_task_via_user.map((t: any) => t.expand.user.expand.friend.nome), ["b", "b"]);
});

Deno.test("expand: a path past 6 levels stops there", async () => {
  const { list } = await setup();
  let [d] = await list(Array(9).fill("friend").join("."));
  let n = 0;
  for (; d?.friend; d = d.friend.expand) n++;
  assertEquals(n, 6);
});

Deno.test("expand: a record shared by two items is a copy in each", async () => {
  const { app } = await setup();
  const { items } = await find({
    collection: "xp_task",
    req: makeReq(app.store),
    overrideAccess: true,
    expand: "user",
  });
  // deno-lint-ignore no-explicit-any
  const [x, y] = (items as any[]).filter((t) => t.expand.user.nome === "a");
  x.expand.user.nome = "changed";
  assertEquals(y.expand.user.nome, "a");
});

Deno.test("expand: a back relation brings at most 1000 records of each target", async () => {
  const { db, a, b } = await setup();
  const ins = db.prepare(`INSERT INTO xp_task (id, created, updated, nome, user) VALUES (?, '', '', 'n', ?)`);
  const insTeam = db.prepare(`INSERT INTO xp_team (id, created, updated, nome, users) VALUES (?, '', '', 'n', ?)`);
  db.exec("BEGIN");
  for (let i = 0; i < 1100; i++) {
    ins.run(`m${String(i).padStart(14, "0")}`, a);
    insTeam.run(`m${String(i).padStart(14, "0")}`, JSON.stringify([a]));
  }
  db.exec("COMMIT");
  const size = (c: CollectionConfig, i: number) => {
    const m = idsPointingAt(db, c, c.fields[i], [a, b]);
    return [m.get(a)!.length, m.get(b)!.length];
  };
  assertEquals([size(task, 1), size(team, 1)], [[1000, 1], [1000, 2]]);
});
