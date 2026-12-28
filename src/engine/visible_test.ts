import { assertEquals } from "@std/assert";
import { defineCollection } from "../core/define.ts";
import { forbidden } from "../core/errors.ts";
import { type AuthUser, LOCKED } from "../core/types.ts";
import { registerCollections } from "../core/registry.ts";
import { createApp } from "../app.ts";
import { dbWith } from "../testing/mod.ts";
import { whoCanView } from "./visible.ts";

const vis_notes = defineCollection({
  slug: "vis_notes",
  fields: [{ name: "team", type: "text" }],
  access: {
    read: ({ user, id }) => {
      if (user?.id === "thrown") throw forbidden();
      if (user?.id === "locked") return id ? LOCKED : true;
      if (user?.id === "all") return true;
      return user?.id === "none" ? false : { team: { equals: String(user?.record.team) } };
    },
  },
});
registerCollections(vis_notes);

const user = (id: string, team = "", collection = "users"): AuthUser => ({ id, collection, record: { id, team } });

Deno.test("whoCanView: each user's own answer to GET /records/:id", async () => {
  const app = createApp({ db: await dbWith([vis_notes]), collections: [vis_notes], adminUiDir: false });
  const note = await app.store.collection(vis_notes).create({ team: "a" });
  const users = [
    user("1", "a"),
    user("2", "b"),
    user("3", "a"),
    user("thrown"),
    user("locked"),
    user("all"),
    user("none"),
    user("su", "", "_superusers"),
  ];
  const ids = async (id: string) => (await whoCanView(app.store, vis_notes, id, users)).map((u) => u.id);
  assertEquals(await ids(note.id), ["1", "3", "all", "su"]);
  assertEquals(await ids("missing"), []);
});
