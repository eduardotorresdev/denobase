import { defineSingleton } from "../../core/define.ts";
import { registerCollections } from "../../core/registry.ts";

/** Shared by singleton_test.ts and the threads it starts. */
export const sg_race = defineSingleton({
  slug: "sg_race",
  fields: [{ name: "fee", type: "number", defaultValue: 7 }],
});
registerCollections(sg_race);
