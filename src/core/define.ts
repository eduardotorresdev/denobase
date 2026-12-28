import type { CollectionConfig } from "./types.ts";
import { assertExpire } from "./expire.ts";
import { assertCollectionOptions } from "./field_options.ts";
import { assertSingleton, type SingletonConfig } from "./singleton.ts";

export { SINGLETON_ID, type SingletonConfig } from "./singleton.ts";

/** Identity helper: keeps literal types, and refuses field settings PB would reject (thumbs sizes) and a bad `expire`. */
export function defineCollection<const C extends CollectionConfig>(config: C): C {
  assertCollectionOptions(config);
  assertExpire(config);
  return config;
}

/**
 * A collection of one record (the store's settings): its id is SINGLETON_ID, it is created from the defaults on first
 * use, and a second one or its delete is a 400 for everyone. Read and write it with `store.singleton(config)`, or as
 * any record by its id.
 */
export function defineSingleton<const C extends SingletonConfig>(config: C): C & { singleton: true } {
  const c = { ...config, singleton: true as const };
  assertSingleton(c);
  return defineCollection(c);
}
