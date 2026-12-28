import type { AuthUser } from "../../core/types.ts";
import type { InferRecord } from "../../core/infer.ts";
import type { Store } from "../../store/mod.ts";
import { devicesCollection, personKey } from "../people/schema.ts";

export type Device = InferRecord<typeof devicesCollection>;

/** The `_devices` rows of one push provider. */
export function devicesOf(store: Store, provider: string) {
  const rows = store.collection(devicesCollection);
  return {
    of: async (user: AuthUser): Promise<string[]> => {
      const where = { person: { equals: personKey(user) }, provider: { equals: provider } };
      return (await rows.find({ where })).map((r) => r.id);
    },
    /** undefined for one deleted meanwhile (a logout), or another provider's. */
    get: async (id: string): Promise<Device | undefined> => {
      const row = await rows.findOne(id);
      return row?.provider === provider ? row : undefined;
    },
    /** Only while it still holds the token that failed: the client may have renewed it. */
    drop: async (d: Device): Promise<void> => {
      const row = await rows.findOne(d.id);
      if (row?.token === d.token) await rows.delete(d.id);
    },
  };
}
