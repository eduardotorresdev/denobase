import type { CollectionConfig } from "./types.ts";

/** The id of the one record of every singleton: PB's id shape (15 of [a-z0-9]), so any PB client takes it. */
export const SINGLETON_ID = "singleton000000";

/** What defineSingleton takes: a collection without what makes no sense for one fixed record. */
export type SingletonConfig = Omit<CollectionConfig, "auth" | "view" | "id" | "expire" | "singleton">;

/** Refuses a singleton whose record could not be made from the defaults, or with settings that contradict it. */
export function assertSingleton(c: CollectionConfig): void {
  if (!c.singleton) return;
  const refuse = (why: string): never => {
    throw new Error(`singleton "${c.slug}": ${why}`);
  };
  for (const k of ["auth", "view", "id", "expire"] as const) if (c[k]) refuse(`"${k}" does not apply to it`);
  for (const f of c.fields) {
    // A beforeValidate hook may fill the field, so only then is a missing default no mistake.
    if (!f.required || f.virtual || f.type === "checkbox" || filledByHook(c, f)) continue;
    const v = f.defaultValue;
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length)) {
      refuse(`required field "${f.name}" needs a defaultValue: the record is created without input`);
    }
  }
}

const filledByHook = (c: CollectionConfig, f: CollectionConfig["fields"][number]) =>
  !!c.hooks?.beforeValidate?.length || !!f.hooks?.beforeValidate?.length;
